-- Mailordomo notifier app (built into build/Mailordomo.app by scripts/install.sh).
--
-- The server writes each notification as a file (title, message) into its data folder's
-- notifications/ and launches this app, which shows them. install.sh writes that folder's path into
-- Contents/Resources/notifications-dir. macOS attributes the notifications to this app (with its
-- icon), so clicking one launches it again with nothing pending, and it then opens the URL from
-- notifications/last-url in the browser.
on run
	set resourcesDir to POSIX path of (path to me) & "Contents/Resources/"
	set notifyDir to ""
	try
		set notifyDir to do shell script "head -n 1 " & quoted form of (resourcesDir & "notifications-dir")
	end try
	if notifyDir is "" then return
	set listing to do shell script "mkdir -p " & quoted form of notifyDir & " && cd " & quoted form of notifyDir & " && (ls -1 *.txt 2>/dev/null || true)"
	if listing is "" then
		set target to "http://localhost:4580/"
		try
			set target to do shell script "head -n 1 " & quoted form of (resourcesDir & "default-url")
		end try
		try
			set target to do shell script "cat " & quoted form of (notifyDir & "/last-url")
		end try
		open location target
		return
	end if
	repeat with fileName in paragraphs of listing
		set filePath to notifyDir & "/" & fileName
		try
			set content to paragraphs of (read (POSIX file filePath) as «class utf8»)
			display notification (item 2 of content) with title (item 1 of content)
		end try
		do shell script "rm -f " & quoted form of filePath
	end repeat
end run
