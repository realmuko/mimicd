' Launch the mimicd watchdog with no console window.
' Keep this file pure ASCII. Build the command with Chr(34) so quoting is unambiguous.
' Optional data\node-path.txt: full path to node.exe; fallback "node".
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = "node"
nodeFile = root & "\data\node-path.txt"
If fso.FileExists(nodeFile) Then
  nodeExe = Trim(fso.OpenTextFile(nodeFile, 1).ReadAll)
  If nodeExe = "" Then nodeExe = "node"
End If
cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & root & "\scripts\watchdog.mjs" & Chr(34)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = root
sh.Run cmd, 0, False
