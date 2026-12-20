package dev.candysweet.datalens.reader

import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.MessageDigest
import java.net.URI
import java.net.URLConnection
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

/** Only compiled into the independently named LAN fixture APK. Never references user CA storage. */
internal class FixtureLanConfig private constructor(
    val origin:RemoteReadContract, val transport:V1HttpsRead, val token:String
){
    companion object {
        private val octet=Regex("0|[1-9][0-9]{0,2}")
        fun forPrivateOrigin(input:String):RemoteReadContract? {
            val c=RemoteReadContract.forOrigin(input) ?: return null
            val host=c.origin.host
            val parts=host.split('.')
            if(c.origin.port !in 1..65535 || parts.size!=4 || parts.any{!octet.matches(it)||it.toInt()>255})return null
            if(parts[0]!="10" && !(parts[0]=="172" && parts[1].toInt() in 16..31))return null
            return c
        }
        fun create(url:String,testRoot:String,bearer:String):FixtureLanConfig {
            val origin=forPrivateOrigin(url) ?: error("需要已批准的测试网 HTTPS 地址")
            return build(origin,testRoot,bearer,null,null)
        }
        fun createExistingWifi(permit:ExistingWifiPermit,testRoot:String,bearer:String,connect:(URI)->URLConnection):FixtureLanConfig =
            build(permit.origin,testRoot,bearer,permit,connect)
        private fun build(origin:RemoteReadContract,testRoot:String,bearer:String,permit:ExistingWifiPermit?,connect:((URI)->URLConnection)?):FixtureLanConfig {
            require(bearer.length in 16..512 && bearer.all {it in 'a'..'z'||it in 'A'..'Z'||it in '0'..'9'||it in "-_~.+/="})
            require(testRoot.length in 16..16384)
            val bytes=Base64.getDecoder().decode(testRoot)
            require(bytes.size in 16..12288)
            val cert=ByteArrayInputStream(bytes).use{ inp->
                val anchor=CertificateFactory.getInstance("X.509").generateCertificate(inp) as X509Certificate
                require(inp.available()==0)
                anchor
            }
            cert.checkValidity()
            require(cert.basicConstraints>=0)
            if(permit!=null){
                val actual=MessageDigest.getInstance("SHA-256").digest(cert.encoded)
                    .joinToString(""){("%02x").format(it.toInt() and 0xff)}
                require(permit.matchesCertificateFingerprint(actual))
            }
            val ks=KeyStore.getInstance(KeyStore.getDefaultType()).apply{load(null,null);setCertificateEntry("in-memory-fixture",cert)}
            val trust=TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply{init(ks)}
            val tls=SSLContext.getInstance("TLS").apply{init(null,trust.trustManagers,null)}
            val transport=if(connect==null)V1HttpsRead(origin,tls.socketFactory,4000,45000)
                else V1HttpsRead(origin,tls.socketFactory,4000,45000,openTransport=connect)
            return FixtureLanConfig(origin,transport,bearer)
        }
    }
}