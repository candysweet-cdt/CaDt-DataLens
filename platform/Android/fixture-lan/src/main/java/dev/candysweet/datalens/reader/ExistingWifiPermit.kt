package dev.candysweet.datalens.reader

import java.time.Instant

/** One test device, one canonical existing Wi-Fi subnet, one exact host, for up to five minutes. */
internal class ExistingWifiPermit private constructor(
    val origin:RemoteReadContract, val cidr:String, val device:String, val caSha256:String,
    private val cutoffWall:Long, private val startMono:Long, private val cutoffMono:Long
) {
    data class LocalIpv4(val address:String,val prefix:Int)
    fun holdsDevice(addresses:List<LocalIpv4>)=addresses.singleOrNull()==LocalIpv4(device,24)
    fun matchesCertificateFingerprint(actual:String)=actual==caSha256
    fun remainingMs(wall:Long,monotonic:Long):Long {
        if(wall<0 || monotonic<startMono || wall>=cutoffWall || monotonic>=cutoffMono)return 0
        return minOf(cutoffWall-wall,cutoffMono-monotonic)
    }
    companion object {
        private val octet=Regex("0|[1-9][0-9]{0,2}")
        private val pin=Regex("[a-fA-F0-9]{64}")
        private const val FIVE_MIN=300000L
        private fun ip(s:String):List<Int>? {
            val p=s.split('.')
            if(p.size!=4 || p.any{!octet.matches(it) || it.toInt()>255})return null
            return p.map{it.toInt()}
        }
        fun parse(url:String,network:String,device:String,fingerprint:String,expiry:String,wall:Long,monotonic:Long):ExistingWifiPermit?=runCatching{
            val origin=RemoteReadContract.forOrigin(url) ?: error("bad origin")
            require(origin.origin.port in 1..65535 && wall>=0 && monotonic>=0 && expiry.endsWith("Z"))
            val host=ip(origin.origin.host) ?: error("bad host ip")
            val own=ip(device) ?: error("bad device ip")
            require(network.endsWith("/24"))
            val subnet=ip(network.removeSuffix("/24")) ?: error("bad cidr")
            require(subnet.take(2)==listOf(192,168) && subnet.last()==0 && "${subnet.joinToString(".")}/24"==network)
            require(host.take(3)==subnet.take(3) && own.take(3)==subnet.take(3))
            require(host.last() in 1..254 && own.last() in 1..254 && host!=own && pin.matches(fingerprint))
            val until=Instant.parse(expiry).toEpochMilli()
            val ttl=Math.subtractExact(until,wall)
            require(ttl in 1..FIVE_MIN)
            ExistingWifiPermit(origin,network,device,fingerprint.lowercase(),until,monotonic,Math.addExact(monotonic,ttl))
        }.getOrNull()
    }
}