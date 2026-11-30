' Launches a single command line with window style 0 (hidden) and exits.
' Usage: wscript.exe run-hidden.vbs "cmd /c ""D:\path\launcher.cmd"""
If WScript.Arguments.Count < 1 Then WScript.Quit 1
CreateObject("WScript.Shell").Run WScript.Arguments(0), 0, False
