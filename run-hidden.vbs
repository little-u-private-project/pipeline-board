' Starts the pipeline board server with no console window (used by the Startup shortcut and start-pipeline-board.cmd).
' Stop it from Task Manager: the node.exe whose command line ends in pipeline-board\server.js.
Set fso = CreateObject("Scripting.FileSystemObject")
CreateObject("WScript.Shell").Run "node """ & fso.GetParentFolderName(WScript.ScriptFullName) & "\server.js""", 0, False
