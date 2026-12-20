package dev.candysweet.datalens.reader

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.graphics.drawable.StateListDrawable
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.roundToInt

internal class StudioViews(val ctx:Activity,val dark:Boolean) {
    val ink=Color.parseColor(if(dark)"#E6E9E1" else "#23332E")
    val faint=Color.parseColor(if(dark)"#9FAC9E" else "#526459")
    val accent=Color.parseColor(if(dark)"#C2E0CF" else "#255B4B")
    val surface=Color.parseColor(if(dark)"#222A25" else "#FCFBF6")
    val rail=Color.parseColor(if(dark)"#161F1A" else "#EDF1E8")
    val selected=Color.parseColor(if(dark)"#354C40" else "#D9E6DA")
    val line=Color.parseColor(if(dark)"#3A473E" else "#D8E0D4")
    val alert=Color.parseColor(if(dark)"#F4BA87" else "#855027")
    fun d(n:Int)=(ctx.resources.displayMetrics.density*n).roundToInt()
    fun column()=LinearLayout(ctx).apply{orientation=LinearLayout.VERTICAL}
    fun row()=LinearLayout(ctx).apply{orientation=LinearLayout.HORIZONTAL;gravity=Gravity.CENTER_VERTICAL}
    fun round(color:Int,r:Int,border:Boolean=false)=GradientDrawable().apply{
        setColor(color);cornerRadius=d(r).toFloat()
        if(border)setStroke(d(1),line)
    }
    fun fill(color:Int,r:Int)=RippleDrawable(ColorStateList.valueOf(Color.argb(43,93,150,112)),round(color,r),round(Color.WHITE,r))
    fun inkLabel(s:String,sp:Int=16,color:Int=ink,strong:Boolean=false)=TextView(ctx).apply {
        text=s;textSize=sp.toFloat();setTextColor(color)
        if(strong)setTypeface(typeface,Typeface.BOLD)
        setLineSpacing(d(3).toFloat(),1f)
    }
    fun touch(s:String,selection:Boolean=false,solid:Boolean=false,onClick:()->Unit)=Button(ctx,null,android.R.attr.borderlessButtonStyle).apply {
        text=s;textSize=14f;isAllCaps=false;minWidth=d(48);minHeight=d(48)
        setPadding(d(11),0,d(11),0)
        gravity=Gravity.CENTER
        setTextColor(if(solid)surface else accent)
        background=fill(if(solid)accent else if(selection)selected else Color.TRANSPARENT,9)
        isSelected=selection
        if(selection || solid)setTypeface(typeface,Typeface.BOLD)
        setOnClickListener{onClick()}
    }
    fun railKeyboardRing(v:Button,active:Boolean){
        val base=if(active)selected else Color.TRANSPARENT
        val normal=v.background
        val keyboard=round(base,9).apply{setStroke(d(2),accent)}
        v.background=StateListDrawable().apply{
            addState(intArrayOf(android.R.attr.state_focused),keyboard)
            addState(intArrayOf(),normal)
        }
    }
    fun rule()=View(ctx).apply{setBackgroundColor(line)}
    fun pad(v:View,x:Int,y:Int)=v.setPadding(d(x),d(y),d(x),d(y))
    fun v(h:Int)=View(ctx).apply{layoutParams=LinearLayout.LayoutParams(1,d(h))}
}
/** Only explicit platform paste actions may read the clipboard; other editor actions remain native. */
internal class ComposerText(ctx:Activity,private val paste:(ComposerText)->Boolean):android.widget.EditText(ctx){
    override fun onTextContextMenuItem(id:Int):Boolean =
        if(id==android.R.id.paste || id==android.R.id.pasteAsPlainText)paste(this)
        else super.onTextContextMenuItem(id)
}

/** Native, intentionally inert: assistant content creates only text/layout views, never URLs or WebViews. */
internal class NativeReadingBody(
    private val u:StudioViews,private val scale:Int,private val assistant:Boolean,
    private val preserveLayout:(()->Unit)->Unit,
){
    val view=u.column()
    private val groups=mutableListOf<TextView>()
    private var label:TextView?=null
    private var source=""
    private var moving=true
    private var ready=false
    private var preferRaw=false
    private var findHit:CurrentFindHit?=null

    fun hasSelection()=groups.any{it.hasSelection()}

    fun show(value:String,live:Boolean){
        if(ready && value==source && live==moving)return
        if(ready && live && moving && value.startsWith(source)){
            val text=label
            if(text!=null){
                text.append(value.substring(source.length));source=value
                return
            }
        }
        source=value;moving=live;ready=true
        if(findHit?.let{!matchesSource(it)}==true)findHit=null
        redraw()
    }
    private fun matchesSource(hit:CurrentFindHit)=
        hit.start>=0 && hit.end>hit.start && hit.end<=source.length &&
            hit.end-hit.start==hit.matched.length && source.regionMatches(hit.start,hit.matched,0,hit.matched.length)
    fun focusFind(hit:CurrentFindHit):Boolean {
        if(!matchesSource(hit))return false
        if(findHit!=hit){findHit=hit;redraw()}
        return true
    }
    fun clearFind(){
        if(findHit!=null){findHit=null;redraw()}
    }
    fun focusedLine(hit:CurrentFindHit):Int? {
        if(findHit!=hit || !matchesSource(hit))return null
        val rich=label ?: return null
        val layout=rich.layout ?: return null
        return rich.top+rich.totalPaddingTop+layout.getLineTop(layout.getLineForOffset(hit.start))
    }
    private fun redraw(){
        val active=findHit
        if(active!=null){
            val text=android.text.SpannableString(source)
            val flags=android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
            text.setSpan(android.text.style.BackgroundColorSpan(u.accent),active.start,active.end,flags)
            text.setSpan(android.text.style.ForegroundColorSpan(u.surface),active.start,active.end,flags)
            // Always use exact raw offsets in the one jump target; never guess across Markdown formatting.
            drawPlain(text)
            return
        }
        if(!assistant || moving){drawPlain(source);return}
        val d=readingDocument(source)
        if(d.formatted)drawDocument(d,preferRaw)else drawPlain(source)
    }
    private fun reset(){
        view.removeAllViews();groups.clear();label=null
    }
    private fun selectable(text:CharSequence,size:Int=scale,color:Int=u.ink,strong:Boolean=false):TextView=
        u.inkLabel("",size,color,strong).apply{
            setTextIsSelectable(true)
            setText(text,TextView.BufferType.EDITABLE)
            groups+=this
        }
    private fun drawPlain(value:CharSequence){
        reset()
        label=selectable(value).also{view.addView(it,-1,-2)}
    }
    private fun styled(text:String):CharSequence {
        val rich=android.text.SpannableStringBuilder()
        for(run in readingRuns(text)){
            val at=rich.length
            rich.append(run.text)
            val flag=android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
            when(run.style){
                ReadingStyle.PLAIN -> Unit
                ReadingStyle.STRONG -> rich.setSpan(android.text.style.StyleSpan(Typeface.BOLD),at,rich.length,flag)
                ReadingStyle.CODE -> {
                    rich.setSpan(android.text.style.TypefaceSpan("monospace"),at,rich.length,flag)
                    rich.setSpan(android.text.style.BackgroundColorSpan(u.selected),at,rich.length,flag)
                }
            }
        }
        return rich
    }
    private fun drawDocument(doc:ReadingDocument,original:Boolean){
        reset()
        val content=u.column()
        view.addView(content,-1,-2)
        val toolbar=u.row().apply{gravity=Gravity.END or Gravity.CENTER_VERTICAL}
        val mode=if(original)"阅读" else "原文"
        toolbar.addView(u.touch(mode){preserveLayout{preferRaw=!original;drawDocument(doc,preferRaw)}}.apply{
            contentDescription=if(original)"切换到阅读排版" else "查看消息原文"
        })
        view.addView(toolbar,-1,-2)
        if(original){content.addView(selectable(doc.raw),-1,-2);return}
        for(block in doc.blocks){
            val v=when(block){
                is ReadingBlock.Text -> selectable(styled(block.text))
                is ReadingBlock.Heading -> selectable(styled(block.text),
                    scale+(7-block.level).coerceIn(2,6),u.ink,true).apply{
                    if(android.os.Build.VERSION.SDK_INT>=28)isAccessibilityHeading=true
                }
                is ReadingBlock.Item -> u.row().apply{
                    gravity=Gravity.TOP
                    addView(u.inkLabel(block.marker,scale,u.accent,true).apply{
                        importantForAccessibility=View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    },u.d(37),-2)
                    addView(selectable(styled(block.text)),LinearLayout.LayoutParams(0,-2,1f))
                }
                is ReadingBlock.Quote -> u.row().apply{
                    background=u.round(u.rail,8)
                    u.pad(this,9,6)
                    addView(selectable(styled(block.text),scale,u.faint),-1,-2)
                }
                is ReadingBlock.Code -> code(block)
            }
            content.addView(v,LinearLayout.LayoutParams(-1,-2).apply{bottomMargin=u.d(if(block is ReadingBlock.Code)8 else 6)})
        }
    }
    private fun code(block:ReadingBlock.Code):View=u.column().apply {
        background=u.round(u.rail,9,true)
        val header=u.row()
        val language=block.language.ifBlank{"代码"}
        header.addView(u.inkLabel(language,13,u.faint,true).apply{u.pad(this,10,0)},LinearLayout.LayoutParams(0,-2,1f))
        header.addView(u.touch("复制"){
            val clipboard=u.ctx.getSystemService(android.content.ClipboardManager::class.java) ?: return@touch
            val clip=android.content.ClipData.newPlainText("代码",block.exact)
            if(android.os.Build.VERSION.SDK_INT>=33)clip.description.extras=android.os.PersistableBundle().apply{
                putBoolean("android.content.extra.IS_SENSITIVE",true)
            }
            clipboard.setPrimaryClip(clip)
            if(android.os.Build.VERSION.SDK_INT<33)android.widget.Toast.makeText(u.ctx,"已复制代码",android.widget.Toast.LENGTH_SHORT).show()
        }.apply{contentDescription="复制代码 "+language})
        addView(header,-1,-2)
        addView(u.rule(),-1,u.d(1))
        val wider=android.widget.HorizontalScrollView(u.ctx).apply{
            isFillViewport=true
            contentDescription="代码块 "+language
            addView(selectable(block.exact,scale-2).apply{
                typeface=Typeface.MONOSPACE
                setHorizontallyScrolling(true)
                u.pad(this,10,7)
            },-2,-2)
        }
        addView(wider,-1,-2)
    }
}
