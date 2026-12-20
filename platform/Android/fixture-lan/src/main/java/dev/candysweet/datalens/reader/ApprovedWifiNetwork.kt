package dev.candysweet.datalens.reader

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.SystemClock
import java.io.Closeable
import java.io.InterruptedIOException
import java.net.Inet4Address
import java.net.Proxy
import java.net.URI
import java.net.URLConnection
import java.util.concurrent.atomic.AtomicBoolean

/** Android adapter; examines only the current device link, requests no scan and changes no system route. */
internal class ApprovedWifiNetwork private constructor(
    private val manager:ConnectivityManager,private val network:Network,val permit:ExistingWifiPermit
) {
    private val revoked=AtomicBoolean(false)
    fun isUsable()=!revoked.get() && remainingMs()>0
    fun remainingMs()=permit.remainingMs(System.currentTimeMillis(),SystemClock.elapsedRealtime())
    fun matchesLink():Boolean =
        isUsable() && manager.activeNetwork==network &&
            manager.getNetworkCapabilities(network)?.let(::safeWifi)==true &&
            manager.getLinkProperties(network)?.let(::safeIpv4)==true
    private fun safeWifi(c:NetworkCapabilities)=c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
        !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
        c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    private fun safeIpv4(link:LinkProperties) = permit.holdsDevice(link.linkAddresses.mapNotNull{
        val a=it.address
        if(a is Inet4Address)a.hostAddress?.let{ip->ExistingWifiPermit.LocalIpv4(ip,it.prefixLength)}else null
    })
    fun connect(uri:URI):URLConnection {
        val chosen=permit.origin.origin
        check(uri.scheme==chosen.scheme && uri.host==chosen.host && uri.port==chosen.port)
        if(!matchesLink())throw InterruptedIOException("approved Wi-Fi or permit expired")
        return network.openConnection(uri.toURL(),Proxy.NO_PROXY)
    }
    fun watch(revoke:()->Unit):Closeable{
        fun invalidate(){if(revoked.compareAndSet(false,true))revoke()}
        val status=object:ConnectivityManager.NetworkCallback(){
            override fun onAvailable(new:Network){if(new!=network)invalidate()}
            override fun onLost(lost:Network){if(lost==network)invalidate()}
            override fun onCapabilitiesChanged(observed:Network,c:NetworkCapabilities){if(observed==network && !safeWifi(c))invalidate()}
            override fun onLinkPropertiesChanged(observed:Network,props:LinkProperties){if(observed==network && !safeIpv4(props))invalidate()}
        }
        manager.registerDefaultNetworkCallback(status)
        if(!matchesLink())invalidate()
        return Closeable{runCatching { manager.unregisterNetworkCallback(status) }}
    }
    companion object {
        fun acquire(context:Context,permit:ExistingWifiPermit):ApprovedWifiNetwork {
            val cm=context.getSystemService(ConnectivityManager::class.java) ?: error("Wi-Fi state unavailable")
            val network=cm.activeNetwork ?: error("No current active network")
            return ApprovedWifiNetwork(cm,network,permit).also{check(it.matchesLink())}
        }
    }
}