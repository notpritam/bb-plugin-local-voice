# Improvements

## Open

## Proposed

- When the server's disk is completely full, bb itself stops answering. Recordings wait on the device and go up once there is room (tested four ways), but the user only learns of it then. Say on the Voice page, and in the row above the composer, when the server is nearly out of space.
- In bb's message box, Claude's lists and paragraphs arrive on one line: bb joins the lines of every transcript before it inserts it. The Recordings page and the mic on other text fields keep them. The plugin could put them back right after bb has inserted the text (`composer.replace`).
- In bb's phone app, music that was playing stays paused after dictating: the page records instead of the phone's own recorder, and only that one tells the music to go on.

## Done

- 1.5.0: no recording is lost. The sound is kept on the device until the server has all of it, goes up in small slices while you speak, and carries on by itself after a network drop, a closed tab or a crash. It is saved first and transcribed second; whisper.cpp takes over when ElevenLabs is down. After a crash or a closed tab, a row above the composer says that the recording is uploading or being transcribed, and then offers its text. The Recordings page plays, downloads, transcribes again and switches between the two texts. Phone recordings of more than about four minutes go through.
- 1.5.0: Claude cleans up dictated text again on hosts that reach Claude only through bb's Account Pooler. The pooler is asked for the way with every dictation; the file it used to be read from is gone since bb 0.52. When Claude does not answer, the Recordings page says so and why.
