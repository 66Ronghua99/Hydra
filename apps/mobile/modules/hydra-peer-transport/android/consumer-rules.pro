# Preserve Android X509TrustManagerExtensions reflection target used by OkHttp 4
# AndroidCertificateChainCleaner when building Response.handshake.peerCertificates.
-keepclassmembers class io.hydra.peertransport.Ed25519PeerTrustManager {
  public java.util.List checkServerTrusted(java.security.cert.X509Certificate[], java.lang.String, java.lang.String);
}

# Preserve JNI entry points into libhydra_mobile_hub.so in R8/ProGuard release APKs.
-keep class io.hydra.peertransport.HydraMobileNative {
  *;
}
