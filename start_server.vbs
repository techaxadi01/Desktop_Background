Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "e:\@Projects\@My Projects\Desktop_Background"
WshShell.Run """C:\Program Files\nodejs\node.exe"" server.js", 0, False
