Option Explicit
Dim shell, files, menu, result
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
menu = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "desktop\pi-planner-menu.pyw")
On Error Resume Next
result = shell.Run("pyw.exe -3 -B """ & menu & """", 1, False)
If Err.Number <> 0 Then
    MsgBox "Install the Python launcher for Windows (pyw.exe) to open PI Planner.", vbExclamation, "PI Planner 5.1"
    WScript.Quit 1
End If
