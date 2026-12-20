# DataLens 平板会话伴侣

原生 Kotlin / Android Views，横屏使用。当前为本地联调版，启动后进入合成工作区，不读 PC 会话，没有联网权限。包含会话导航、搜索、逐会话草稿、流式收发、停止、权限确认/问答、附件预览与外屏只读监看。实际覆盖与未放行项看 [PC 对齐清单](PC-PARITY.md)。

- 宽横窗双栏；窄横窗能打开会话列表。Android 16 用系统返回回调关闭侧栏。
- 主界面请求两向横屏，target 36 Activity 有平台 opt-out。若系统要求竖向/方形窗口则提示拉宽，保留会话。参见 [Android 官方规则](https://developer.android.com/develop/adaptive-apps/guides/app-orientation-aspect-ratio-resizability)。
- 外屏监看必须由用户选屏和会话，独立于内屏切换，只显示所选合成回合的回复，离开前台关闭；系统可能拒绝某些屏幕。未验收外屏真机。
- 文件选择只读取显示名称与大小，不读正文，不保留 URI 权限，不上传。

## 构建与核对
Android Studio / Gradle 9.6.1，AGP 9.3.1，compileSdk/targetSdk 36，minSdk 26。常规入口 `gradle :app:assembleDebug`。

Windows 没有 AGP 缓存时用 `./build-offline.ps1 -AndroidSdk <已有SDK> -GradleLib <gradle-9.6.1/lib> -Jdk <JDK17>`。需 SDK platform 36、build-tools 37.0.0。只在本项目 out 目录生成临时构建物；离线签名只为测试完整性，每次不同，不能覆盖之前不同签名的 APK。不要用正式密钥，也不要把合成版当正式更新。脚本会编译实际启动 Activity、运行 Kotlin 行为断言、验证 APK 签名和对齐。设备上的触控、输入法、软键盘、旋转/外屏需实测。

读协议可另加 `-RemoteVectors ../../internal/remoteworkspace/testdata/v1_readonly_vectors.json`（从本目录运行、向量存在时）。Go 同一向量由 Windows JVM 验证共享语义投影；Android 使用同一有界严格解码器，已在 Windows JVM 验证、并编译进 APK，未在设备运行。不会发起网络访问。

不能用当前同步夹具替代生产网络：生产须单独提供设备绑定、标准 HTTPS、授权代际、后台取消、命令回执和未知结果核对。

Windows 与 Go 合成只读联调记录：[TLS-VALIDATION.md](TLS-VALIDATION.md)。真平板只能使用显式构建的 [独立私网验收变体](fixture-lan/README.md)，不能用本地合成默认 APK 验证联网。