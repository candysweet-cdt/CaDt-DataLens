Unicode true

####
## CaDt-DataLens 安装包模板
##
## 注册表集成（文件关联 / 右键菜单 / PATH / Agent Skill）不在 NSIS 里重复实现，
## 安装时调用 datalens.exe --integrate=...，卸载时调用 --unintegrate=all，
## 与程序内“设置 → 系统集成”共用同一套逻辑。
##
## 构建：powershell -ExecutionPolicy Bypass -File scripts/build-installer.ps1
## 注意：v3 没有 wails build——wails_tools.nsh 是手工维护文件（发版同步版本号），自定义直接改本文件。
####

# 安装后的可执行文件名；程序内的 `datalens` 命令、Agent Skill 文档都按这个名字工作
!define PRODUCT_EXECUTABLE "datalens.exe"
!define UNINST_KEY_NAME "CaDt-DataLens"

!include "wails_tools.nsh"
!include "LogicLib.nsh"

VIProductVersion "${INFO_PRODUCTVERSION}.0"
VIFileVersion    "${INFO_PRODUCTVERSION}.0"

VIAddVersionKey "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey "FileDescription" "${INFO_PRODUCTNAME} Installer"
VIAddVersionKey "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey "ProductName"     "${INFO_PRODUCTNAME}"

# 代码签名：构建脚本传入 -DSIGNTOOL=... -DSIGN_ARGS=... 时，
# 由 NSIS 在编译期对安装包和生成的卸载程序签名（%1 为待签名文件）
!ifdef SIGNTOOL
  !finalize '"${SIGNTOOL}" ${SIGN_ARGS} "%1"'
  !uninstfinalize '"${SIGNTOOL}" ${SIGN_ARGS} "%1"'
!endif

ManifestDPIAware true

!include "MUI.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchApp
!define MUI_ABORTWARNING

# 旧版程序曾用 HideWindow(SW_HIDE) 拉起安装包：STARTUPINFO 的 wShowWindow 会让 NSIS
# 按 SW_HIDE 显示主窗口——进程活着、桌面上却看不到向导。首个页面的显示回调发生在
# 主窗创建之后，这里无条件按正常态显示并置前，老版本客户端拉起的向导也能看见。
!define MUI_PAGE_CUSTOMFUNCTION_SHOW EnsureWindowVisible
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString SEC_APP_NAME       ${LANG_ENGLISH}     "CaDt-DataLens (required)"
LangString SEC_APP_NAME       ${LANG_SIMPCHINESE} "CaDt-DataLens（必需）"
LangString SEC_APP_DESC       ${LANG_ENGLISH}     "Main program, Start Menu shortcut and uninstall entry. Installs the WebView2 Runtime when missing."
LangString SEC_APP_DESC       ${LANG_SIMPCHINESE} "主程序、开始菜单快捷方式和卸载项；缺少 WebView2 运行时自动安装。"

LangString SEC_ASSOC_NAME     ${LANG_ENGLISH}     "File associations (JSON, YAML, CSV, ...)"
LangString SEC_ASSOC_NAME     ${LANG_SIMPCHINESE} "文件关联（JSON / YAML / CSV 等）"
LangString SEC_ASSOC_DESC     ${LANG_ENGLISH}     "Adds the supported formats to 'Open with'. Does not change the system default app."
LangString SEC_ASSOC_DESC     ${LANG_SIMPCHINESE} "把支持的格式加入“打开方式”，不修改系统默认程序。写入当前用户注册表。"

LangString SEC_MENU_NAME      ${LANG_ENGLISH}     "Explorer context menu"
LangString SEC_MENU_NAME      ${LANG_SIMPCHINESE} "资源管理器右键菜单"
LangString SEC_MENU_DESC      ${LANG_ENGLISH}     "Adds 'Open with CaDt-DataLens' for files, folders and folder background."
LangString SEC_MENU_DESC      ${LANG_SIMPCHINESE} "为文件、文件夹和文件夹空白处添加“用 CaDt-DataLens 打开”。"

LangString SEC_SKILL_NAME     ${LANG_ENGLISH}     "Agent Skill (optional)"
LangString SEC_SKILL_NAME     ${LANG_SIMPCHINESE} "注册全局 Agent Skill（可选）"
LangString SEC_SKILL_DESC     ${LANG_ENGLISH}     "Writes usage instructions to ~/.agents/skills and ~/.claude/skills so AI agents can call this app."
LangString SEC_SKILL_DESC     ${LANG_SIMPCHINESE} "把使用说明写入 ~/.agents/skills、~/.claude/skills，让 AI agent 学会调用本程序打开和定位文件。"

LangString SEC_PATH_NAME      ${LANG_ENGLISH}     "Add to user PATH (optional)"
LangString SEC_PATH_NAME      ${LANG_SIMPCHINESE} "加入用户 PATH（可选）"
LangString SEC_PATH_DESC      ${LANG_ENGLISH}     "Type 'datalens' in any new terminal to open that directory. Only affects newly started shells."
LangString SEC_PATH_DESC      ${LANG_SIMPCHINESE} "之后在任意目录的命令行输入 datalens 就以该目录为工作区打开；仅对新开的命令行窗口生效。"

LangString SEC_DESKTOP_NAME   ${LANG_ENGLISH}     "Desktop shortcut (optional)"
LangString SEC_DESKTOP_NAME   ${LANG_SIMPCHINESE} "创建桌面快捷方式（可选）"
LangString SEC_DESKTOP_DESC   ${LANG_ENGLISH}     "Creates a CaDt-DataLens shortcut on the desktop."
LangString SEC_DESKTOP_DESC   ${LANG_SIMPCHINESE} "在桌面创建 CaDt-DataLens 快捷方式。"

LangString RUNNING_PROMPT     ${LANG_ENGLISH}     "CaDt-DataLens is still running after being asked to quit. Force close it and continue?"
LangString RUNNING_PROMPT     ${LANG_SIMPCHINESE} "CaDt-DataLens 未能在 15 秒内自动退出。是否强制结束它并继续安装？"
LangString PLUGINS_PROMPT     ${LANG_ENGLISH}     "Also delete the plugins folder in the install directory? Choose No to keep your plugins."
LangString PLUGINS_PROMPT     ${LANG_SIMPCHINESE} "是否同时删除安装目录下的 plugins 文件夹？选择“否”将保留已安装的插件。"

Name "${INFO_PRODUCTNAME}"
# 资产名带版本号：旧版客户端的内置更新按资产名缓存到 updates\<资产名>，文件名跨版本
# 固定会让老客户端永远复用旧缓存；新客户端也按版本分目录缓存，两边都不再串版本。
OutFile "..\..\bin\${INFO_PROJECTNAME}-${INFO_PRODUCTVERSION}-${ARCH}-installer.exe"

!ifdef WAILS_INSTALL_SCOPE
  !if "${WAILS_INSTALL_SCOPE}" == "user"
    InstallDir "$LOCALAPPDATA\Programs\${INFO_PRODUCTNAME}"
  !else
    InstallDir "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
  !endif
!else
  InstallDir "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
!endif

ShowInstDetails show

!macro read_install_location
  !ifdef WAILS_INSTALL_SCOPE
    !if "${WAILS_INSTALL_SCOPE}" == "user"
      ReadRegStr $0 HKCU "${UNINST_KEY}" "InstallLocation"
    !else
      ReadRegStr $0 HKLM "${UNINST_KEY}" "InstallLocation"
    !endif
  !else
    ReadRegStr $0 HKLM "${UNINST_KEY}" "InstallLocation"
  !endif
  # 升级时沿用上次安装目录（包括用户自定义的路径）
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
!macroend

!macro write_install_location
  !ifdef WAILS_INSTALL_SCOPE
    !if "${WAILS_INSTALL_SCOPE}" == "user"
      WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
    !else
      WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
    !endif
  !else
    WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  !endif
!macroend

# 判断程序是否在运行：设置 $0 = "0" 表示有实例存活。
# 只看安装后的名字 ${PRODUCT_EXECUTABLE}；构建产物 CaDt-DataLens.exe 也可能在跑，
# 两个都查一遍（同一次 tasklist 里 findstr 交替匹配）。
!macro app_is_running
  nsExec::Exec 'cmd /c tasklist /NH | findstr /I /C:"${PRODUCT_EXECUTABLE}" | findstr /V /I /C:"installer.exe"'
  Pop $0
!macroend

# 覆盖安装/卸载前让运行中的实例自己退出，不再要求用户手动关程序。
#
# 步骤：
#   1) 用已安装目录里的 exe 发 `--quit`。单实例 ID 是固定的（"cadt-datalens-…"），
#      所以即使正在跑的是便携副本，转发也会落到真正的主实例上；它收到后先结算
#      AI 回合（工具卡标中断、写队列落盘、释放租约），6 秒内退出。
#   2) 最多轮询 15 秒（结算上限 6 秒 + 启动/退出的余量）。
#   3) 仍未退出才强制结束：交互模式先问一句，静默模式（/S）直接结束。
#   4) 强制结束也失败就报错退出，"安装成功"的假象比失败更糟。
!macro ensure_app_closed
  !insertmacro app_is_running
  ${If} $0 == "0"
    # 先请求优雅退出（旧版 exe 不识别该开关时退化成普通转发，下面的等待会兜住）
    StrCpy $3 6
    ${If} ${FileExists} "$INSTDIR\${PRODUCT_EXECUTABLE}"
      Exec '"$INSTDIR\${PRODUCT_EXECUTABLE}" --quit'
      StrCpy $3 30
    ${EndIf}
    StrCpy $2 0
    wait_exit:
      Sleep 500
      IntOp $2 $2 + 1
      !insertmacro app_is_running
      ${If} $0 != "0"
        Goto app_closed
      ${EndIf}
      ${If} $2 < $3
        Goto wait_exit
      ${EndIf}
    # 15 秒还没退：交互模式让用户决定，静默模式直接结束
    IfSilent force_kill
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "$(RUNNING_PROMPT)" IDYES force_kill
    Abort
    force_kill:
      nsExec::Exec 'cmd /c taskkill /F /IM "${PRODUCT_EXECUTABLE}"'
      Pop $0
      Sleep 1000
      !insertmacro app_is_running
      ${If} $0 == "0"
        SetErrorLevel 66
        Abort
      ${EndIf}
    app_closed:
  ${EndIf}
!macroend

Function .onInit
  !insertmacro wails.checkArchitecture
  !insertmacro read_install_location
  !insertmacro ensure_app_closed
FunctionEnd

Function LaunchApp
  SetOutPath $INSTDIR
  Exec '"$INSTDIR\${PRODUCT_EXECUTABLE}"'
FunctionEnd

# 欢迎页显示回调：把被 SW_HIDE 启动信息藏起来的主窗口重新显示并置前。
Function EnsureWindowVisible
  System::Call 'user32::ShowWindow(p $HWNDPARENT, i 5)'
  System::Call 'user32::SetForegroundWindow(p $HWNDPARENT)'
FunctionEnd

!macro run_integration ACTION
  nsExec::ExecToLog '"$INSTDIR\${PRODUCT_EXECUTABLE}" "--integrate=${ACTION}"'
  Pop $0
  ${If} $0 != "0"
    DetailPrint "integrate ${ACTION} exited with $0"
  ${EndIf}
!macroend

Section "$(SEC_APP_NAME)" SEC_APP
  SectionIn RO
  !insertmacro wails.setShellContext

  # 缺少 WebView2 运行时则静默安装（bootstrapper 由 wails build -webview2 download 内置）
  !if /FileExists "tmp\MicrosoftEdgeWebview2Setup.exe"
    !insertmacro wails.webview2runtime
  !endif

  SetOutPath $INSTDIR
  !insertmacro wails.files

  CreateShortcut "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"

  !insertmacro wails.writeUninstaller
  !insertmacro write_install_location
SectionEnd

Section "$(SEC_ASSOC_NAME)" SEC_ASSOC
  SetOutPath $INSTDIR
  !insertmacro run_integration assoc
SectionEnd

Section "$(SEC_MENU_NAME)" SEC_MENU
  SetOutPath $INSTDIR
  !insertmacro run_integration menu
SectionEnd

Section "$(SEC_SKILL_NAME)" SEC_SKILL
  SetOutPath $INSTDIR
  !insertmacro run_integration skill
SectionEnd

Section "$(SEC_PATH_NAME)" SEC_PATH
  SetOutPath $INSTDIR
  !insertmacro run_integration path
SectionEnd

Section "$(SEC_DESKTOP_NAME)" SEC_DESKTOP
  CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_APP} "$(SEC_APP_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_ASSOC} "$(SEC_ASSOC_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_MENU} "$(SEC_MENU_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_SKILL} "$(SEC_SKILL_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_PATH} "$(SEC_PATH_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_DESKTOP} "$(SEC_DESKTOP_DESC)"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function un.onInit
  !insertmacro ensure_app_closed
FunctionEnd

Section "uninstall"
  !insertmacro wails.setShellContext
  # Remove only this installed copy; never remove another portable copy.
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "CaDt-DataLens"
  StrCmp $0 '"$INSTDIR\${PRODUCT_EXECUTABLE}" --tray' 0 +2
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "CaDt-DataLens"

  # 先撤销文件关联/右键菜单/PATH/Agent Skill，再删除程序文件；%APPDATA% 下的配置保留
  nsExec::ExecToLog '"$INSTDIR\${PRODUCT_EXECUTABLE}" "--unintegrate=all"'
  Pop $0

  Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"
  Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"

  !insertmacro wails.deleteUninstaller

  # 插件目录属于用户数据，默认保留（静默卸载也保留）
  IfFileExists "$INSTDIR\plugins\*.*" 0 remove_all
  IfSilent remove_keep
  MessageBox MB_YESNO|MB_ICONQUESTION "$(PLUGINS_PROMPT)" IDNO remove_keep

  remove_all:
  RMDir /r "$INSTDIR"
  Goto uninstall_done

  remove_keep:
  Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
  RMDir "$INSTDIR"

  uninstall_done:
SectionEnd
