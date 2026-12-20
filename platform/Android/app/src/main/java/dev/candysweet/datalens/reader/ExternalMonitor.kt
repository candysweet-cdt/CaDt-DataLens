package dev.candysweet.datalens.reader

import android.app.Activity
import android.app.AlertDialog
import android.app.Presentation
import android.content.Context
import android.hardware.display.DisplayManager
import android.graphics.Color
import android.view.Display
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Local display only. It shows one explicitly chosen synthetic transcript, not a mirror. */
@Suppress("DEPRECATION")
internal class ExternalMonitor(private val activity:Activity) {
    private val dm=activity.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
    private var pane:Pane?=null
    private var chooser:AlertDialog?=null
    var foreground=false
    val isOpen:Boolean get()=pane!=null
    fun toggle(ref:ThreadRef,target:MonitorTarget,source:(MonitorTarget)->MonitorText?) {
        if(pane!=null){close();return}
        if(!foreground || source(target)==null)return
        val same=activity.window.decorView.display?.displayId ?: Display.DEFAULT_DISPLAY
        val candidates=dm.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION)
            .filter{it.isValid && it.displayId!=same && it.flags and Display.FLAG_SECURE!=0}
        if(candidates.isEmpty()){
            AlertDialog.Builder(activity).setTitle("未发现兼容外屏").setPositiveButton("确定",null).show()
            return
        }
        chooser=AlertDialog.Builder(activity).setTitle("在副屏监看「"+ref.name+"」")
            .setItems(candidates.map{it.name}.toTypedArray()){_,i->
                val d=candidates[i]
                if(!foreground || !d.isValid || d.flags and Display.FLAG_SECURE==0 || source(target)==null)return@setItems
                val p=Pane(activity,d,target)
                try{
                    p.setOnDismissListener{if(pane===p)pane=null}
                    p.show();pane=p;update(source)
                }catch(_:WindowManager.InvalidDisplayException){
                    AlertDialog.Builder(activity).setTitle("这块屏幕无法打开监看").setPositiveButton("确定",null).show()
                }catch(_:SecurityException){
                    AlertDialog.Builder(activity).setTitle("系统不允许使用这块外屏").setPositiveButton("确定",null).show()
                }
            }.setNegativeButton("取消",null).show()
    }
    fun update(source:(MonitorTarget)->MonitorText?){
        val p=pane ?: return
        val text=source(p.target) ?: run{close();return}
        p.refresh(text)
    }
    fun close(){val q=chooser;chooser=null;q?.dismiss();val p=pane;pane=null;p?.dismiss()}
    private class Pane(ctx:Context,d:Display,val target:MonitorTarget):Presentation(ctx,d) {
        private lateinit var headline:TextView
        private lateinit var excerpt:TextView
        private lateinit var scroller:ScrollView
        private var last:MonitorText?=null
        override fun onCreate(savedInstanceState:android.os.Bundle?){
            super.onCreate(savedInstanceState)
            window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
            window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.MATCH_PARENT)
            val root=LinearLayout(context).apply{
                orientation=LinearLayout.VERTICAL;setBackgroundColor(Color.rgb(25,35,29))
                val p=(resources.displayMetrics.density*28).toInt().coerceAtLeast(8);setPadding(p,p,p,p)
            }
            headline=TextView(context).apply{textSize=25f;setTextColor(Color.rgb(198,226,207))}
            excerpt=TextView(context).apply{textSize=20f;setTextColor(Color.rgb(230,235,221));setLineSpacing(8f,1f)}
            root.addView(headline,-1,-2)
            scroller=ScrollView(context).apply{addView(excerpt,-1,-2)};root.addView(scroller,-1,-1)
            setContentView(root)
        }
        fun refresh(v:MonitorText){
            if(v==last)return
            last=v;headline.text=v.title
            excerpt.text=v.text.ifEmpty{"等待回复"}
            scroller.post {if(isShowing)scroller.scrollTo(0,(excerpt.bottom-scroller.height).coerceAtLeast(0))}
        }
    }
}