package dev.candysweet.datalens.reader

fun main(args:Array<String>){
    val ok=listOf("https://10.8.9.4:8443","https://172.16.0.4:8443","https://172.31.255.45:8443")
    val no=listOf("http://10.8.9.4:8443","https://10.8.9.4","https://8.8.8.8:443","https://127.0.0.1:443",
        "https://192.168.1.2:443","https://172.15.0.1:8443","https://172.32.0.1:8443","https://10.010.0.3:8484",
        "https://[::1]:443","https://test.lan:443","https://10.0.0.3:443/x","https://u@10.0.0.3:443",
        "https://10.0.0.3.:443","https://10.256.0.3:443","https://10.0.0.3:443/#x")
    check(ok.all{FixtureLanConfig.forPrivateOrigin(it)!=null})
    check(no.none{FixtureLanConfig.forPrivateOrigin(it)!=null})
    for(bad in listOf("not-a-certificate-that-is-intentional", "AAAA".repeat(20))){
        check(runCatching{FixtureLanConfig.create(ok.first(),bad,"not_a_real_token_0123456789")}.isFailure)
    }
    // Explicit existing-wifi mode: separate allowlist, target and device caps, expiration and certificate pin.
    val now=java.time.Instant.parse("2026-12-20T00:00:00Z")
    val wall=now.toEpochMilli();val mono=42001L
    val approved="https://192.168.12.20:8443";val cidr="192.168.12.0/24";val ip="192.168.12.21"
    val pin="01aef432".repeat(8)
    fun grant(host:String=approved,network:String=cidr,device:String=ip,fp:String=pin,ttl:Long=300000L)=
        ExistingWifiPermit.parse(host,network,device,fp,now.plusMillis(ttl).toString(),wall,mono)
    check(FixtureLanConfig.forPrivateOrigin(approved)==null)
    val allow=grant() ?: error("test-only approved /24 rejected")
    check(allow.origin.origin.toString()==approved+"/")
    check(allow.matchesCertificateFingerprint(pin))
    check(grant(fp=pin.uppercase())!!.matchesCertificateFingerprint(pin))
    check(!allow.matchesCertificateFingerprint("ff".repeat(32)))
    check(allow.remainingMs(wall,mono)==300000L)
    check(allow.remainingMs(wall-1000,mono+299999L)==1L)
    check(allow.remainingMs(wall-1000,mono+300000L)==0L)
    check(allow.remainingMs(wall+300000L,mono+10)==0L)
    check(allow.remainingMs(wall,mono-1)==0L)
    val correct=ExistingWifiPermit.LocalIpv4(ip,24)
    check(allow.holdsDevice(listOf(correct)));check(!allow.holdsDevice(emptyList()))
    check(!allow.holdsDevice(listOf(correct,ExistingWifiPermit.LocalIpv4("192.168.12.22",24))))
    check(!allow.holdsDevice(listOf(correct.copy(prefix=16))))
    check(!allow.holdsDevice(listOf(correct.copy(address="192.168.13.21"))))
    for(net in listOf("192.168.12.2/24","192.168.12.0/16","192.168.12.0/25","192.168.012.0/24","10.0.0.0/24","192.168.12.0/024","192.168.12.0%/24"))check(grant(network=net)==null)
    for(addr in listOf("http://192.168.12.20:8443","https://192.168.12.0:8443","https://192.168.12.255:8443","https://192.168.13.20:8443","https://8.8.8.8:443","https://10.0.0.1:8443","https://192.168.12.20","https://192.168.12.20:65536","https://user@192.168.12.20:8443","https://192.168.12.20:8443/other"))check(grant(host=addr)==null)
    for(dev in listOf("192.168.12.20","192.168.13.21","192.168.12.255","192.168.12.021","192.168.12.0","10.0.0.21"))check(grant(device=dev)==null)
    for(bad in listOf("","01".repeat(31),"0Z".repeat(32),":"+pin))check(grant(fp=bad)==null)
    for(ttl in listOf(-1L,0L,300001L,600000L))check(grant(ttl=ttl)==null)
    require(args.size==1)
    val der=java.io.File(args.single()).readBytes()
    val fingerprint=java.security.MessageDigest.getInstance("SHA-256").digest(der).joinToString(""){"%02x".format(it.toInt() and 255)}
    val encoded=java.util.Base64.getEncoder().encodeToString(der)
    val reached=mutableListOf<java.net.URI>()
    fun opener(uri:java.net.URI):java.net.URLConnection {reached+=uri;throw java.io.IOException("Synthetic no-network opener")}
    val syntheticToken="fixture_only_0123456789"
    val match=grant(fp=fingerprint)!!
    val cfg=FixtureLanConfig.createExistingWifi(match,encoded,syntheticToken,::opener)
    check(runCatching{cfg.transport.catalog(syntheticToken)}.exceptionOrNull() is java.io.IOException)
    check(reached.single().toString()=="$approved/v1/catalog")
    check(runCatching{FixtureLanConfig.createExistingWifi(allow,encoded,syntheticToken,::opener)}.isFailure)
    check(reached.size==1)
    println("PASS: fresh synthetic CA and approved pin can reach only the fake exact-origin opener; mismatched pin cannot.")
    println("PASS: existing-wifi explicit scope, exact /24 and device, CA pin identity, wall/monotonic cap. No sockets.")
    println("PASS: LAN fixture scope (canonical private IPv4/HTTPS/port), certificate parse rejection. No network.")
}