# Keep JavascriptInterface methods intact for WebView JS bridge
-keepattributes *Annotation*
-keepclassmembers class com.azuma.antigravity.MainActivity$AntigravityJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
