package dev.candysweet.datalens.reader

/** Strict bounded JSON subset for the integer-only v1 envelopes (no Android parser extensions). */
internal object AndroidReadJson {
    fun shape(raw:String):Any? {
        require(raw.length<=262144 && raw.encodeToByteArray().size<=262144)
        return Parser(raw).read()
    }
    private class Parser(val src:String) {
        private var at=0
        private var nodes=0
        private fun current()=src.getOrNull(at)
        private fun fail():Nothing=throw IllegalArgumentException("Invalid v1 JSON")
        private fun spaces(){while(current().let{it==' '||it=='\n'||it=='\r'||it=='\t'})at++}
        private fun take(c:Char):Boolean=if(current()==c){at++;true}else false
        private fun need(c:Char){if(!take(c))fail()}
        fun read():Any? {
            val v=value(0);spaces();if(at!=src.length)fail()
            return v
        }
        private fun value(depth:Int):Any? {
            if(depth>10 || ++nodes>8192)fail()
            spaces()
            return when(val c=current()){
                '{' -> {
                    at++;spaces();val parts=linkedMapOf<String,Any?>()
                    if(!take('}'))while(true){
                        spaces();val key=quoted()
                        if(parts.containsKey(key))fail()
                        spaces();need(':');parts[key]=value(depth+1);spaces()
                        if(take('}'))break
                        need(',')
                    }
                    parts
                }
                '[' -> {
                    at++;spaces();val items=mutableListOf<Any?>()
                    if(!take(']'))while(true){
                        items+=value(depth+1);spaces()
                        if(take(']'))break
                        need(',')
                    }
                    items
                }
                '"' -> quoted()
                'n' -> literal("null",null)
                't' -> literal("true",true)
                'f' -> literal("false",false)
                '-' , in '0'..'9' -> number()
                else -> fail()
            }
        }
        private fun <T> literal(s:String,value:T):T {
            if(!src.startsWith(s,at))fail()
            at+=s.length;return value
        }
        private fun number():Long{
            val start=at;take('-')
            if(!take('0')){
                if(current()?.let {it in '1'..'9'}!=true)fail()
                while(current()?.let {it in '0'..'9'}==true)at++
            }
            return src.substring(start,at).toLongOrNull() ?: fail()
        }
        private fun quad():Char {
            var n=0
            repeat(4){
                val c=current() ?: fail()
                val p=when(c){in '0'..'9'->c-'0';in 'A'..'F'->c-'A'+10;in 'a'..'f'->c-'a'+10;else->fail()}
                n=n*16+p;at++
            }
            return n.toChar()
        }
        private fun quoted():String{
            need('"');val t=StringBuilder()
            while(true){
                val c=current() ?: fail();at++
                when(c){
                    '"'->break
                    '\\'-> {
                        val e=current() ?: fail();at++
                        t.append(when(e){
                            '"','\\','/'->e
                            'b'->'\b';'f'->'\u000C';'n'->'\n';'r'->'\r';'t'->'\t';'u'->quad()
                            else->fail()
                        })
                    }
                    else -> {if(c<' ')fail();t.append(c)}
                }
            }
            var i=0
            while(i<t.length){
                val c=t[i++]
                if(c in '\uD800'..'\uDBFF' && (i>=t.length || t[i++] !in '\uDC00'..'\uDFFF'))fail()
                if(c in '\uDC00'..'\uDFFF')fail()
            }
            return t.toString()
        }
    }
    fun catalog(raw:String)=RemoteWire.catalog(shape(raw))
    fun snapshot(raw:String)=RemoteWire.snapshot(shape(raw))
    fun frame(raw:String)=RemoteWire.frame(shape(raw))
    fun error(raw:String)=RemoteWire.error(shape(raw))
}