package dev.candysweet.datalens.reader

import android.app.AlertDialog
import android.view.View
import android.widget.*
import android.text.Editable
import android.text.TextWatcher

internal fun EditText.changed(block:(String)->Unit) = addTextChangedListener(object:TextWatcher{
    override fun beforeTextChanged(s:CharSequence?,start:Int,count:Int,after:Int){}
    override fun onTextChanged(s:CharSequence?,start:Int,before:Int,count:Int){block(s?.toString().orEmpty())}
    override fun afterTextChanged(s:Editable?){}
})

internal fun searchDialog(u:StudioViews,studio:Studio,select:(String)->Unit) {
    val base=u.column().also{u.pad(it,20,0)}
    val query=EditText(u.ctx).apply{hint="会话标题或内容";isSingleLine=true;setTextColor(u.ink);setHintTextColor(u.faint)}
    val hits=u.column()
    val scroll=ScrollView(u.ctx).apply{addView(hits)}
    base.setBackgroundColor(u.surface)
    base.addView(query,-1,-2);base.addView(scroll,-1,u.d(190))
    val dlg=AlertDialog.Builder(u.ctx).setTitle("搜索会话").setView(base).setNegativeButton("关闭",null).create()
    fun search(s:String){
        hits.removeAllViews()
        if(s.isBlank()){return}
        val got=studio.search(s)
        if(got.isEmpty())hits.addView(u.inkLabel(if(studio.online)"没有匹配的会话" else "离线，搜索不可用",14,u.faint))
        got.forEach { h ->
            val button=u.touch(h.thread.name+"\n"+h.excerpt) { dlg.dismiss();select(h.thread.id) }
            hits.addView(button,-1,-2)
        }
    }
    query.changed(::search)
    dlg.show()
}
internal fun settingsDialog(u:StudioViews,large:Boolean,follow:Boolean,apply:(Boolean,Boolean,Boolean)->Unit){
    val base=u.column().also{u.pad(it,20,10);it.setBackgroundColor(u.surface)}
    val dark=Switch(u.ctx).apply{text="深色外观";isChecked=u.dark;setTextColor(u.ink);minHeight=u.d(48)}
    val big=Switch(u.ctx).apply{text="大字号阅读";isChecked=large;setTextColor(u.ink);minHeight=u.d(48)}
    val tail=Switch(u.ctx).apply{text="在页尾时跟随新输出";isChecked=follow;setTextColor(u.ink);minHeight=u.d(48)}
    listOf<View>(dark,big,tail).forEach{base.addView(it,-1,-2)}
    AlertDialog.Builder(u.ctx).setTitle("阅读设置").setView(base).setNegativeButton("取消",null)
        .setPositiveButton("应用"){_,_->apply(dark.isChecked,big.isChecked,tail.isChecked)}.show()
}
internal fun approvalDialog(u:StudioViews,card:PendingCard,action:CardAction,submit:()->Unit) {
    AlertDialog.Builder(u.ctx).setTitle(action.label).setMessage(card.detail)
        .setNegativeButton("返回",null).setPositiveButton(action.label){_,_->submit()}.show()
}
internal fun questionsDialog(u:StudioViews,c:PendingCard,allow:(List<Answer>)->Unit) {
    val base=u.column().also {u.pad(it,16,4);it.setBackgroundColor(u.surface)}
    val values=mutableMapOf<String,()->Answer>()
    for(q in c.questions){
        base.addView(u.inkLabel(q.prompt,16,u.ink,true))
        val multi=linkedSetOf<String>()
        val radio=RadioGroup(u.ctx)
        val ids=mutableMapOf<Int,String>()
        val custom=if(q.custom)EditText(u.ctx).apply{
            hint="填写其他答案";maxLines=2;filters=arrayOf(android.text.InputFilter.LengthFilter(300));setTextColor(u.ink)
        }else null
        for(o in q.options){
            if(q.multi){
                base.addView(CheckBox(u.ctx).apply {
                    text=o.title;setTextColor(u.ink);minHeight=u.d(48)
                    setOnCheckedChangeListener{_,yes->if(yes)multi.add(o.id)else multi.remove(o.id)}
                },-1,-2)
            }else {
                val id=View.generateViewId();ids[id]=o.id
                radio.addView(RadioButton(u.ctx).apply{
                    this.id=id;text=o.title;setTextColor(u.ink);minHeight=u.d(48)
                })
            }
        }
        if(!q.multi)base.addView(radio,-1,-2)
        if(custom!=null)base.addView(custom,-1,-2)
        values[q.id]={
            val own=custom?.text?.toString()?.trim().orEmpty()
            val chosen=if(q.multi)multi.toSet() else if(own.isNotBlank())emptySet()else ids[radio.checkedRadioButtonId]?.let(::setOf).orEmpty()
            Answer(q.id,chosen,own)
        }
        base.addView(u.v(6))
    }
    val scroll=ScrollView(u.ctx).apply{addView(base)}
    val dialog=AlertDialog.Builder(u.ctx).setTitle(c.title).setView(scroll).setNegativeButton("取消",null).setPositiveButton("提交",null).create()
    dialog.show()
    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        val result=c.questions.map{values.getValue(it.id)()}
        if(c.accepts("answer",result)){dialog.dismiss();allow(result)}
        else Toast.makeText(u.ctx,"还有未完成的题目",Toast.LENGTH_SHORT).show()
    }
}