# Changelog

All notable changes to Kima will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

> [!IMPORTANT]
> ### Upgrading to 1.13.1
> - **1.13.1 can't be rolled back to 1.13.0 once it has started.** Redis 8 rewrites its file in a format 1.13.0 can't read, and 1.13.0 then fails to start. To go back anyway, restore `/data/redis` from a backup made before upgrading, or remove it (everyone signs in again). The example `docker-compose.yml` moves its Redis to 8.2, so the same applies there: restore or remove its Redis volume.
> - **Subsonic apps that sign in with a token and a salt (`t=` and `s=`) need a new app key.** Keys made before 1.13.1 can't be used that way; make a new one in Settings under You > Apps and use it as the app's password. The apps list marks the keys that need replacing.

### Security
- The web interface runs on Next.js 16.4.6, which fixes seven moderate advisories in 16.4.1. Two server libraries (an XML parser and an address parser) are updated for denial-of-service fixes.
- Every image moves from Debian 12 to Debian 13, which fixes 7 of the image's 9 critical security findings and nearly half of its high ones. Debian has no fix yet for the rest. ffmpeg moves from 5.1 to 7.1 and Redis from 7.0 to 8.0. Redis 8 is licensed under the AGPL or source-available licenses, not BSD. Postgres stays at 16.16, and analysis results are unchanged.
- The Python build tool in the images (setuptools) moves to 84.2.1, which removes two high findings in older copies of other packages it carried.
- The separate backend, frontend and analyzer images now take Debian's latest updates when they are built, as the all-in-one image already did. This fixes a zlib finding in the analyzer images.
- The separate backend and frontend images no longer carry npm, as the all-in-one image already did, and start the server with node directly. This removes six high findings in the copy of npm that came with Node.
- Kima's own images now have no known security finding with a fix available, apart from three setuptools records in pip's own list of what it bundles: pip carries only a part of setuptools none of them touch, and no newer pip exists. The web app takes DOMPurify 3.5.1, cross-spawn 7.1.2 and ws 8.23.1, and the backend fast-xml-parser 5.12.1; the separate frontend and backend images drop the packages only their build needs; the analyzers take pip 26.3 and the fixed Python `semver` (3.1.3). The example `docker-compose.yml` moves to pgvector 0.8.7 and Redis 8.2, whose images carry newer fixes (Redis 8.0's image was last rebuilt in April); existing databases and Redis data load unchanged.
- The example `docker-compose.yml` now publishes Postgres and Redis on the host machine only (`127.0.0.1`). Before, anything on your network could reach them: Postgres with the default password `changeme`, Redis with no password at all. Kima itself reaches them inside Docker, so nothing changes for it; to reach them from another machine, remove the `127.0.0.1:` and set a strong `POSTGRES_PASSWORD`.

### Changed
- Every busy indicator (confirm dialog, inline status, cards, the play button, the vibe toggle, lyrics, the mood mixer, what's new, the activity tabs) now shows the same gradient spinner as the rest of Kima.
- Playlist and album song rows share one look: the play button is named after its song, the drag handle sits with the row's other buttons, and the song's length shows in the last cell. The column names over playlists, browsed playlists, mixes and Discover share one shade and spacing.
- Primary buttons, the play button and the search box use one dark text colour on amber and one hover and hint colour.
- The new-playlist panel's public/private switch is a standard button.
- The top-bar search box is a shade darker, so it lights up on hover like the buttons beside it.
- The top bar's buttons (sync, activity, settings, logout, and the phone menu) are now one round shape, with logout marked in red, and the mood legend's hover preview clears when you move off it or close it.
- The sync, retry and refresh-mixes buttons show the same spinner as the rest of Kima while they work.
- A share link opens with a large heading carrying the shared item's name, above its card.
- Downloading an album from its own page now shows it in activity as "artist - title", as the artist page does, and a download that fails to start says why.
- **Artwork has a fine edge and a slight dim that lifts when you point at it.** Artist pictures are soft squares like album covers, not circles.
- **Controls that sit together share one shape.** The collection's tabs, sort and filter controls are matching pills.
- **The player bar is calmer and easier to read.** Shuffle, the skips, play and repeat sit together in the middle; vibe, lyrics, the sleep timer, volume and full screen move to the right. The 30-second skips show their number clearly, play and pause are solid, and the volume handle shows only when you point at it, like the progress bar's.
- **Page titles are cleaner.** Album, artist, playlist, mix, podcast and audiobook pages drop the small label above the title, the title scales with the window, and the details under it are separated evenly. A playlist's buttons sit right under its title, and an empty playlist says how to add songs.
- **Section headers stay on one line.** Their buttons (refresh, the mood mixer, episode order) are plain quiet icons with their name on hover, sorting and "show all" are the same quiet text, and on a phone the small source label steps aside so the title fits.
- **Album pages mark the playing song like every other list,** with a plain highlight instead of a coloured edge.
- **Cards keep their play button out of the artwork until you point at or tab to them.** On touch screens it is always there.
- **A mix's buttons sit right under its title,** and a mix with no colour of its own sits on the plain page.
- **Discover's page before the first playlist is simpler:** what it does, then one button to build it.
- **The progress bar can be moved with the keyboard:** arrows skip 5 seconds, Page Up and Page Down 30, Home and End go to either end.
- **Pages that built their own copy of a common control now use the shared one, and look like it:**
  - Refresh, sync and retry buttons (audiobooks, podcasts, playlists, Discover) show the app's usual spinner while they work.
  - A share link's item and the sidebar's daily mixes are normal Kima cards; daily mixes show what the mix is on hover, on the home page too.
  - A share link's player has the app's usual progress bar, which moves with the keyboard, and its previous, next, mute and volume controls are named for screen readers, which read the item's name once. Dragging the volume up after muting brings the sound back.
  - Search results, Discover's unavailable albums and browsed Deezer playlists use the usual song row. A song or album with no preview is dimmed with "no preview available".
  - Album and artist pages have the same download button. On an artist page, "download all" keeps its name on a phone.
  - Sign-in and setup forms share one input and error style, and errors are read out by screen readers. Activity rows (notifications and imports) share one row: actions show on hover, and the import progress uses the usual bar. The TV search box is round like the top-bar search. Settings and vibe progress bars match.
  - The import-playlist and sync progress bars are the app's usual amber bar (the import bar was green), the "view playlist" button after an M3U import is the usual button, and the vibe page's now-playing play button is the usual play disc, a little larger and with a focus ring for keyboard users. The vibe page's search box is one control on desktop and phone, and pressing Enter to confirm an IME composition no longer picks a track by accident.
  - The library refine sheet and the vibe mood list now work like Kima's other dialogs: Tab stays inside, the page behind doesn't scroll, and they close on Escape or a press outside.
  - Play, close, mute, back, sync and logout buttons use the shared buttons: a share link's play button is brand amber, the audiobook page has the usual play disc with round reset and "mark as completed" buttons (no longer green), and Discover's "build this week's playlist" button has the usual button shape.
- Downloading a file from Soulseek search answers at once and opens Activity, where the download shows running until it ends; before, the button waited for the whole file. As many files download at a time as the Soulseek concurrent downloads setting says (4 unless you change it), and the rest show as queued while they wait their turn, from the web and from apps alike. The setting caps every Soulseek transfer, an album's songs and playlist imports included, and a change applies at once, to downloads already under way too: raising it starts queued downloads straight away. Time spent waiting doesn't count toward the 2-hour limit on a download.
- Songs in your collection (the tracks tab) now look like song rows on album and playlist pages: borderless, with the playing song's moving note. On phones, add to queue, add to playlist and delete sit behind one ⋯ button per song, so song titles have room again.
- The answer buttons in What's new and the mood mix choice use the standard button look: a border, a bolder label, and dimmed while they can't be used.
- A failed song's retry button on a playlist now hovers to white, like the remove button beside it, and still turns amber while the retry is in progress.
- The "songs in your library" and "albums to download" sections on the playlist import page, and each person's group in Soulseek's grouped view, now tell screen readers whether they are open. They share one look: Soulseek groups show the file count without brackets and their arrow on the right, as the import page does, and a long name is cut short before its count is. Each header shows the amber focus ring when reached by keyboard.
- On the radio page, the "by mood" note sits closer to its heading. On a podcast you don't follow, there is less space under the "latest episodes" note.
- The sleep timer's options work like the app's other popovers: opening them puts the keyboard focus on the first option, Tab stays inside them, and closing them returns the focus to the timer button.
- The all-in-one image updates its database at start with the same steps as the separate backend image, and logs the same `[MIGRATE]` lines; like it, it now stops at start when it cannot mark an older database's first migration applied, instead of carrying on. The separate backend image no longer waits 3 seconds before that update.
- The release radar no longer asks Lidarr for its whole artist list on every load to count monitored artists; a change made directly in Lidarr shows up within 30 seconds.
- The database drops 31 duplicate or unused indexes, so writes to those tables are a little lighter and the database is smaller.
- The Discover artist page now hides demos, interviews, audio dramas, audiobooks and spoken-word releases from an artist's albums, the same as the library artist page. An artist with more than 100 albums or EPs on MusicBrainz now lists all of them on both artist pages (a Discover page already viewed in the last day shows the full list once its cache expires).
- Opening a podcast's similar shows, and refreshing a show with many episodes, makes fewer round trips to Redis and the database, so both are faster.
- Discover checks each candidate album against your library once instead of twice, so weekly runs on large libraries are lighter.
- Stats, browse playlists, audiobook series and Discover pages refresh through the shared cache. Discover reloads right after retrying unavailable albums instead of after 15 seconds. Browse playlists are cached for 10 minutes and shared with Home, clearing a search no longer re-requests, and a failed search or playlist read shows an error state without hiding what was already there.

### Removed
- The unused image backfill status and start endpoints (`/api/library/image-backfill/*`); the image backfill still runs at startup.

### Fixed
- Stopping the all-in-one container now shuts Kima down cleanly. The analyzers stop first, then the backend gets up to 8 seconds to finish the download checks and webhook events in hand, then Redis and the database close. Before, the stop signal never reached the backend, and the database was cut off. This takes longer than Docker's default 10 seconds, so give the container 30: `--stop-timeout 30` with `docker run`, `stop_grace_period: 30s` in Compose. The install docs and the all-in-one Compose files now do.
- A wrong Lidarr API key no longer pauses Lidarr or holds downloads as "waiting for Lidarr": each download fails at once with "Lidarr refused the API key" and Soulseek takes over, a search Lidarr already started fails the same way, and admins get one "Lidarr refused the API key" notice until the key works again.
- Re-deciding everything now drops the enrichment jobs still waiting in the queue, also reopens songs a worker was in the middle of, and counts only the songs it actually reopened. A recording or fingerprint job that finishes after its song was reopened writes nothing, and the log says its late answer was refused.
- A library scan after you remove a lot of music at once (a drive, a big folder, or a large album of untagged files) no longer stalls or fails and rolls back the whole scan. Songs that have another copy still hand their plays, likes, playlist entries and share links over to it.
- Playlist, browsed playlist and Discover lengths are rounded to the nearest minute like a mix's, a playlist of short songs says "1 min" instead of "0 min", and a length on the hour reads "2 hr".
- Discover generation logs (`logs/discovery`) no longer pile up: starting a generation keeps the newest 20.
- Discover settings opened for the first time from two places at once no longer fail to load with "Failed to get configuration".
- Building the web app from source with only `BACKEND_URL` set now sends its `/api` requests to that backend, as its server-side requests already did.
- The Discover page shows when your week was last made ("updated <date>") again: no week had been recording it.
- On a TV, space in a drop-down list or an editable field no longer plays or pauses, and on other screens keys pressed in a drop-down list (arrows, letters, space) work the list instead of seeking, changing the volume or skipping.
- A download Kima removed the moment Lidarr grabbed it no longer ties itself to your album, a refused grab still releases the album when Soulseek had taken over, and a download waiting for Lidarr to come back is no longer marked as held once Lidarr grabs it.
- A stopped playlist import, album download or Discover download now cancels the Soulseek transfers it had running and removes their partial files, instead of letting them finish and land files after the stop, even when the stop comes just as a song finishes; a manual Soulseek download stopped as it finishes no longer leaves its file behind either.
- A download whose Lidarr search never leaves Lidarr's queue is now given up on after 15 minutes (the next source takes it, or it fails as 'search stuck in lidarr') instead of staying in progress forever; a Discover or bundle album that Lidarr no longer has now ends as 'not in lidarr' instead of 'no sources available'.
- Clearing Discover now lists the albums another listener's week still holds apart from the rest, saying they stay while that week holds them (no 'clear again' hint), and keeps an album another listener's week holds under the same artist and title even when no release id matches. A database fault during a clear is reported as Kima's own, not Lidarr's.
- A playlist import with an unknown album no longer marks a track failed because another track whose name starts the same failed, no longer counts tracks as downloaded when the import was stopped mid-search or a download was rejected, and stopping it no longer hangs when it has more tracks than the download concurrency.
- A download waiting on Lidarr no longer attaches to a download you just cancelled or removed: Kima waits a minute for Lidarr's list to catch up, and a replayed grab for a download Kima already removed is ignored, including one Kima only learns of later from Lidarr's history (it counts from when Lidarr grabbed it, not when Kima read it). A real re-grab of the same release within that minute can take about a minute longer to start showing. When Lidarr's history can't be read, Lidarr events Kima already received but has not handled yet are still handled on the next check instead of waiting for the history to answer, and shutting Kima down stops a history catch-up from taking in more events.
- A download Lidarr grabs again after Kima removed it, and the import or failure that follows, is now picked up at once instead of being ignored for 30 days, and a bundle of more than 100 albums is read whole from Lidarr's history. A Soulseek download no longer fails when Lidarr deletes the album it first tried.
- A Discover clear no longer drops the finished download rows of another listener's week that is still running, so that week's counts and playlist stay right.
- A download held while Lidarr was down and then found to be in your library no longer risks keeping its album watched in Lidarr if Kima restarts at the wrong moment: the release is now recorded in the same step that marks the download complete, and retried until Lidarr lets go.
- A Discover clear no longer deletes or stops watching an album another listener's current Discover week still holds, including a finished week they can still play; the notification tray says it kept the album and why. An album from another listener's failed week, a finished week over a week old, or a week they have since replaced is cleared as before.
- When Kima briefly can't read its Lidarr settings (for example a database hiccup just after you save them), it no longer treats Lidarr as turned off. Cancelling or removing a download keeps one Lidarr may hold and stops it at Lidarr on the next check, clearing Discover keeps an album Lidarr may hold instead of deleting its files, and downloading an album says to try again shortly rather than that Lidarr isn't set up. In that moment an album download now waits for Lidarr instead of failing as "Lidarr not enabled", a download whose Lidarr search may still be running is not failed, and Discover's artist clean-up reports that it could not read Lidarr instead of saying Lidarr isn't set up. Lidarr settings you save while Kima is reading them are no longer lost until a restart. Saving Lidarr settings while an album is being added, searched for or tagged no longer fails that download or step with a "Cannot read properties of null" error: what was under way finishes against the Lidarr it started with. After pointing Kima at another Lidarr, album requests no longer use the old Lidarr's artist list for up to 30 seconds, and a Lidarr set up only through `LIDARR_*` environment variables keeps working after Lidarr settings are saved instead of acting as off until a restart.
- Cancelling Discover now keeps the week cancelled at every stage. Before, a week still being put together could start after you cancelled, and one cancelled after its downloads finished, while its songs were being picked, could tell you it had ended and then show its songs as ready anyway. A week that times out or is cleaned up at that point now stays failed too, and the Discover page no longer flips back to scanning after you cancel.
- Cancelling a Discover generation now stops it within a few seconds, even part-way through looking up albums, and a cancel that hits an error part-way still stops a generation that hasn't made its week yet. Pressing generate before it has stopped says a generation is already in progress, instead of letting the cancelled one go on to make its week. An album still waiting its turn to download when you cancel is no longer sent to Lidarr or Soulseek afterwards. A release download you cancel or remove before its turn no longer logs an error saying it did not start. Cancelling a Discover week also stops its downloads still being searched for on Soulseek within a few seconds, even when Kima hits a fault part-way through the cancel: they show as cancelled and no other source is tried, where before they ran on until they finished or timed out.
- The Discover page's progress no longer steps backwards when an update arrives late: an ended week stays ended, and a week that reached scanning no longer shows downloading again. A running week also no longer disappears from the page when its status can't be read after a reconnect. A week you just cancelled, or one that started while the page was reading its status, now shows as it is rather than as the older status.
- The Discover page no longer keeps showing "generating" when a generation fails before it makes its week: the notification tray says why, and the notice clears when a later generation makes its week. A generation that can't work by trying again (Discover turned off, no listening history yet, no new albums found, member downloads not allowed, no download source set up, or a database fault a retry would hit again, such as a missing table after a failed update) now fails at once with that reason, instead of being tried three times. Finding nothing while ListenBrainz, Deezer or MusicBrainz is down, paused or refusing Kima no longer counts as "no new albums": the generation tries again, and if the sources still don't answer, the tray says so; a database hiccup while albums are checked is tried again the same way. Before, a member without download permission was told nothing at all; now they are told once, not again each week. With no download source set up, a generation now stops before it clears last week's Discover albums, and says so once in the same way. A generation stopped by Kima restarting more than once says so instead of "something went wrong". When you open the page, it now shows a generation that is under way, including one waiting to retry.
- A Discover generation that hit an error after making its week, or was restarted part-way, no longer makes a second week for the same generation and no longer clears the first one's albums: trying again picks up the week it made and starts only the downloads it hadn't started. That holds when Redis drops out while the week's downloads start, too: each album is sent to Lidarr or Soulseek once, and an album you retry from the notification tray is started by that retry alone. Generating again from the Discover page still makes a fresh week.
- A Discover week that hits an error while its songs are being picked now fails at once, with the reason. Before, it could sit at scanning for up to an hour before timing out.
- A Discover download that times out is now stopped in Lidarr too: it leaves Lidarr's queue (with no blocklist or new search) and its album is no longer watched, unless another download still wants it. A download Soulseek had taken over stops as well. It still shows as failed with the timeout's reason. Before, Lidarr or Soulseek kept fetching it and the album could arrive after the week had ended. If Lidarr can't be reached, Kima tries again on its next check.
- After a Discover week finishes, its leftover Lidarr queue items are now cleared even when removing the week's unneeded artists from Lidarr fails. A week whose playlist was saved just as the database connection dropped now finishes the same way: the Discover page hears at once that it is ready, and its leftover queue items and unneeded artists are cleared.
- Discover's cancel button now waits for the server and says "cancelling…" meanwhile. If it can't cancel right then, the week keeps showing as generating and the button says "couldn't cancel, try again"; before, the page stopped showing the week as generating even when the cancel had failed.
- The separate backend image, started on a database from before migrations were tracked, now applies every database update after the initial one, as the all-in-one image does. It used to mark them all applied without running them, leaving such a database without later tables and columns.
- Deleting an album now removes its emptied folder, wherever it is filed, along with any cover art, `.nfo` or other leftovers and nested disc folders, the way deleting an artist does. Before, the folder stayed unless it was named after the album's artist and title and was completely empty.
- An album, artist, playlist, mix or Discover play button whose queue is loaded and paused now says "resume", including after a reload, because pressing it picks the queue up where it was, with any songs you added. Before, the album, artist, mix and Discover buttons said "play" but resumed anyway.
- A server error while checking a password, on the web or in a Subsonic app, no longer counts as one of the 20 wrong tries that lock an account for 15 minutes.
- Podcast episodes from some hosts (such as The Daily) no longer sit at 0:00 the first time they play: those hosts refused the name Kima asked under.
- Song lists are one tab stop per song (the play button) instead of two. On an album page, a song you can only preview now has that one button too, named for its preview and showing pause while the preview plays; the separate preview button is gone.
- Previews are named the same everywhere ("play preview of …" / "pause preview of …"), a loading preview's button says pause and the row shows it as playing, a double click on a preview row no longer stops it, an artist page's preview-only top songs now start from the row's number button (the separate hover icon is gone), and the vibe map's search text stays when the window switches between desktop and phone layout.
- Pressing Enter on a focused song row (the TV remote) plays it on the artist page's popular songs, as it already did on albums.
- On the search page, the TV remote can now select a song row to play it.
- On the search page, the TV remote can now reach Soulseek results and press their download buttons, in both the flat and the grouped view.
- On a TV, the Soulseek search page's filters, sort, view switch, row checkboxes, group headers and download-selected button can now be reached and used with the remote, and a download keeps the remote's place. A file you have started now stays marked as started, so it can't be started twice and download-selected skips it; if the start fails it can be tried again. The download-selected count only counts rows that are shown and not yet started, and select-all unticks only the rows shown. A download-selected that meets a full Soulseek line now stops there and files one notice saying how many files were not started, instead of one failure notice per file; those files can be tried again.
- Dialog titles are now read out in lowercase by screen readers, matching the rest of the interface.
- Audiobook and podcast progress that fails to save is tried again at the same spot, and a book's first save is never skipped. A failed "finished" save is sent again later for each book or episode, until the server takes it, refuses it, or a newer save of that item works; timeouts and rate limits keep retrying. The server refuses a progress save with no time, a time that is negative or not a number, or a finished flag that is not true or false. A book's time is held to its length in the library, and a podcast's to the length the player sent.
- Starting a library scan says "only an admin can scan the library" only when the server actually refuses for that reason, not for any error that mentions an admin.
- Soulseek downloads no longer leave stray connections open, two downloads from the same person share one connection, and a peer that never answers is given up on after 10 seconds. A download let go of closes its peer connection at once, a peer that later offers it is told it was cancelled, and a peer file connection that never says which download it is for is closed after 10 seconds. A download cut off because Kima's own Soulseek connection dropped fails at once with "The Soulseek connection closed before the download finished", without putting the peer on hold; before, it waited 2 minutes and blamed the peer.
- Placeholders, confirmation dialog buttons and messages, and notification text are lowercase everywhere, like the rest of the app.
- A spinner no longer draws blank when another spinner of the same size is hidden.
- Saving or clearing audiobook progress while Audiobookshelf is off now fails with a clear error instead of looking saved. The API answers 400, as sync already did.
- Shared songs in .ape and .wv play with the right audio type, and a shared file with an unknown extension is sent as audio instead of a download. Deleting a song whose file is already gone no longer logs a failure.
- Soulseek downloads no longer lose a live peer connection when an older connection to the same peer closes, and a stray peer socket error no longer goes unhandled or tells the peer a false "cannot connect".
- Buttons inside forms no longer send the form by accident. The full-screen player's previous, rewind, forward, shuffle and repeat buttons have names for screen readers, and the mood legend tells a screen reader it is a dialog.
- A failed playlist rename closes the editor, keeps the old name and warns once, whether you pressed Enter or clicked away.
- Pressing Enter to confirm typed text in an input method (such as Japanese or Chinese) no longer plays a song row or saves a playlist rename.
- Soulseek tells the network when a connection to a peer fails, including a file transfer that never connects, so the next source is tried sooner.
- When marking an audiobook or podcast episode finished fails, for example as your session expires, it is kept and sent again after you sign in, or with the next save once something else plays. If the server refuses it (the episode is gone, Audiobookshelf is off), you see the same failure as a first save refused. Other progress is not resent: the next save replaces it. Podcast progress at the position already saved is no longer sent twice.
- Podcast progress from a player that sends no length, or a length of 0, is saved, and the episode's known length is kept. Such an episode now shows how far you are through it, using the episode's own length, in the show's episode list, up next, continue listening and the home page's recently listened cards, instead of 0%.
- Deleting a song, album or artist now says how many files could not be removed from disk, instead of only logging it.
- The apps list in Settings marks each app key made before 1.13.1 with "replace for token login", so you know which keys Subsonic apps using token login can't sign in with.
- **Subsonic apps that use token login (Tempo, Navic, AmpSonic and others) can sign in with an app key.** They were refused with "token authentication is not supported". Kima now keeps an encrypted copy of each new app key so the app's hash of the key and a salt can be checked. Your account password still can't be used this way. A wrong token counts toward the same limit as wrong passwords only at an account that has a key a token could match, so a key made before 1.13.1 never locks you out of password login. Every failed token login answers "wrong username or app key. token login needs an app key made in kima 1.13.1 or later.", whether the name or the key was wrong, and the lockout now says "too many wrong sign-in tries".
- **Kima starts again after the disk filled up.** A full disk could damage Redis's saved file so that Redis refused to start and nobody could sign in until an admin repaired the file by hand. The all-in-one image now checks the file at every start. A damaged file is repaired, with a copy of the damaged one kept in a dated `aof-damaged-` folder inside `/data/redis`, and the start log says so. If it can't be repaired, the damaged files are kept in that folder, Redis starts empty and everyone signs in again. Old copies are never deleted, so remove them when you no longer need them.
- A failed download now gives a plain reason: that Lidarr or Soulseek could not be reached, took too long to answer, or answered with an error (with its HTTP status); that a Soulseek peer is offline, took too long, dropped the connection or no longer shares the file (also when Kima could not reach the peer at all, which used to say only "could not connect"; an offline peer is now reported straight away, and a refused connection is no longer called a time-out); that slskd would not queue the download, was too busy to queue it, no longer has it, could not finish it or stopped it, or that the download was cancelled in slskd (before, slskd's raw state, such as "slskd download Completed, Errored"); that the disk is full or read-only, Kima may not write the file, a folder is in its way, the server has too many files open or the file name is too long; that MusicBrainz could not give the track list; that the Lidarr address answers but is not Lidarr (a proxy), with the status it answered; that Lidarr refused the API key, which now fails the download at once; or "Something went wrong on the server; the log has the details". Before, it could show raw internal error text, such as a database error, a network address or a file path. Reasons written for you, such as Lidarr not knowing an album, Soulseek's sign-in being refused or a peer refusing a file, are unchanged.
- A retried download no longer gives up early with "Lidarr's search grabbed nothing" by timing its wait from the earlier search, and a failed release Lidarr reports again for a download that has used its last release now ends it instead of searching again.
- "Clean up stale jobs" in settings now stops the downloads it ends in Lidarr too: each leaves Lidarr's queue (with no blocklist or new search) and its album is no longer watched, unless another download still wants that album. Before, a cleaned-up download showed as failed while Lidarr kept fetching it, and the album could still arrive. The downloads it ends now read as cancelled, as when you cancel them yourself, so you get no failure notice and a Discover album it ends is not marked unavailable.
- Pressing "Clean up stale jobs" while Lidarr can't be reached now keeps a download Lidarr still holds on your downloads list, still running, until Kima has stopped it in Lidarr once Lidarr is back. Before, the row showed as cleaned up even when Lidarr refused to let go and kept the album watched and fetched it, and nothing asked Lidarr again.
- A download Kima is waiting to stop in Lidarr (after a cancel, remove, timeout or stale cleanup) now finishes when the album has since been deleted from Lidarr: a removed download leaves your list and a cancelled one shows as cancelled. Before, Kima kept asking Lidarr to stop watching an album it no longer had, and the download stayed on your list, still running.
- Cancelling or removing a download within a minute of Lidarr grabbing it now stops it in Lidarr. Before, Lidarr's queue did not list it yet, so Kima counted it as stopped while Lidarr went on fetching it. Such a download now stays on your list, still running, until Kima has stopped it in Lidarr on a later check, as when Lidarr can't be reached. A torrent Lidarr grabs again after you cancelled it once can now be cancelled too, and Kima now handles its failures: before, Kima took it for the download it had already removed.
- A Lidarr queue of over 1000 items is now read whole. Before, Kima read only the first 1000, so a download further down counted as gone: it could fail as "Removed in Lidarr" while Lidarr kept fetching it, and cancelling or removing it counted it as stopped without asking Lidarr. A Lidarr taking over 30 seconds to answer no longer makes Kima skip that round of download checks.
- A Soulseek download Kima gives up on, because it took too long, hit an error or you cancelled it, no longer keeps downloading in slskd. Before, the transfer stayed in slskd's queue, so the peer could still send the file hours later into slskd's downloads folder, where Kima never picked it up, and it held one of slskd's download slots meanwhile. A stopped download now keeps its slot until slskd has cancelled it, a queue request to slskd that fails cancels whatever slskd may have queued for it, and an slskd that stops answering is counted lost after three failed checks (about 90 seconds). Each download now follows the transfer slskd made for it, so letting go of one no longer cancels another download of the same file; a queue request slskd is slow to answer is waited on for up to 50 seconds, and a transfer it queues after Kima has given up is cancelled when slskd answers. A transfer removed in slskd fails its download at once instead of after 10 minutes, a reply slskd cuts off part way no longer leaves the download hanging, and file names with accented or non-Latin letters are no longer garbled. Soulseek downloads started together all queue, even when slskd is busy: Kima asks slskd two at a time, asks again when slskd says it is busy, and a download that still cannot be queued says slskd was too busy. The wait for a turn to ask slskd never counts against a download's timeout and never puts its peer on cooldown.
- The active downloads list in Activity counts running and queued downloads apart, as in "4 downloading · 1 queued", and a queued download no longer shows a moving bar, there or in the "all" list, where it now reads "queued". Before, every download was shown as downloading.
- When a playlist import starts, its "songs still downloading" count now covers only the albums you selected. Before, it showed every song the library lacked until the server's count arrived, and showed them even to someone who may not download. It also follows the import as it runs, so "import now" shows its songs still downloading and the refresh button.
- When importing a playlist, "albums to download" now counts every album it lists. Albums with no MusicBrainz match were listed and selected for download but left out of the count, and when no album had a match the section didn't show at all, though those albums were still selected.
- When importing a playlist, the import button and progress count an album once when you've selected more than one edition of it. One song or album now reads "1 song" or "1 album" across the page, not "1 songs" or "1 albums". "Import now" counts and downloads each album once too. The "songs still downloading" count after an import counts a song on two editions of an album once.
- When importing a playlist with only Lidarr set up, an album MusicBrainz finds no match for is shown greyed out with the reason, and is not selected. Lidarr can only fetch an album by its MusicBrainz id, so before, the album was selected and its download always failed.
- When importing a playlist, an album with no album id (from a YouTube, SoundCloud or Mixcloud playlist, when MusicBrainz finds no match) now downloads when you select it. Before, the import page skipped it, and "Import now" merged every such album into one download.
- An import that can't start now says why on its button, even when the server couldn't record the failure. Before, Activity showed a generic "failed to start import" notice, and a second notice for the same import came half an hour later.
- Tapping outside the refine panel on a phone no longer opens what is underneath.
- Double-clicking or double-tapping a button, link or menu in a song row (add to queue, like, add to playlist, ⋯) no longer also plays the song. A double click or double tap on the rest of the row still plays it.
- A download Kima runs itself (a playlist song retry, a manual Soulseek download, a Soulseek album) no longer stays "processing" forever when Kima restarts partway. It now shows as failed with "Download stopped when Kima restarted - try again", and the song or album can be retried; before, every retry answered that it was already being retried. A manual Soulseek download stopped this way leaves no half-downloaded file behind in your music folder. Downloads Lidarr is handling carry on as before. If Kima could not check at start, it now fails them within a couple of minutes instead, and a manual Soulseek download failed that late leaves no half-downloaded file either. A Lidarr download Kima was just picking up again when it restarted now fails the same way at start, instead of waiting until it timed out, and a retried download is no longer failed as "never started" because of a timer left from the attempt it replaces.
- A download Kima runs itself that is still going after 2 hours now shows as failed with "Download took over 2 hours - try again", instead of staying "processing" until Kima restarts.
- When a Lidarr release fails, Kima no longer starts a new search for a download that was cancelled, removed or failed meanwhile, or one Soulseek took over, and one album's search error no longer stops the other albums of the same download from being searched again.
- A download cancelled or removed while Kima moves it on to its next source no longer counts as failed, in a Discover week's counts too, and a database hiccup while checking a download, or whether its import or Discover week still wants it, no longer fails it when it can still go on.
- With no settings saved yet, a playlist import and the album queue download from Soulseek four albums at a time, as the setting's default says, where they used one.
- A Soulseek album download no longer fails with "Download never started - timed out" when it takes over 10 minutes. Its job shows as running from the moment Soulseek starts.
- When the first download source fails and the other one takes over (Soulseek then Lidarr, or Lidarr then Soulseek), Activity shows one download that carries on and completes; when both fail, it fails once and gives each source's reason. Before, it showed a failed download and a "failed" notice, then a second download for the same album.
- Clicking download twice on the same Soulseek search result starts it once; the second click answers with the download already running. Retrying a failed manual Soulseek download now downloads the same file from the same peer again, with the same answers as clicking download (already downloading, or too many waiting). Downloads started before this version can't be retried this way: retrying one says to search for the file again, and so does its reason when a restart or the 2-hour limit stops it.
- A manual Soulseek download stopped by the 2-hour limit now stops its transfer too, instead of carrying on unseen and holding a download slot.
- A manual Soulseek download that Kima fails for stalling no longer leaves its half-written files in your music folder, and a download that was resumed or restarted while Kima was checking for stuck ones is no longer failed by mistake as stalled or never started.
- Cancelling or removing a manual Soulseek download now stops it at once, even while Kima is still signing in to Soulseek or reaching the peer, instead of only once that finished.
- A Soulseek song is downloaded once at a time, however many people ask for it. When someone else is already downloading the same song into the same album folder, Kima says it's already queued by another user instead of fetching it again; once it lands it's in the library for everyone. Asking for a song you're already downloading, from another Soulseek user sharing it, answers with the download already running.
- Downloading or retrying a Soulseek song that's already in your library doesn't download it again; Kima tells you it's already in your library. A stray or unreadable file, or a folder, at the song's place in your music folder is downloaded over, and a library song that reaches the place while a download runs is kept. Retrying one someone else is downloading says it's already queued by another user, and keeps the failed download in Activity so you can retry it if theirs fails.
- A song downloaded from Soulseek, from search or automatically, goes into the artist and album folders (and over the file) you already have when their names differ only in capital letters or in how an accent is stored (for example "LOW" and "Low"), instead of making a second copy beside them.
- A Soulseek download you stop just as its file lands now removes only the file it wrote.
- When Soulseek finds only some of an album's songs and Lidarr then starts on the whole album, the songs Soulseek got are removed, so the album isn't left with two copies of them. They are also removed when Lidarr already has the album. While the download waits for an unreachable Lidarr they are kept, and they go once Lidarr is back and starts the album.
- When the songs Soulseek got were already in your library (a scan ran in between) and are then removed, they leave your library, playlists, mixes and apps at once, instead of staying listed and failing to play until the next scan. If Lidarr puts a song back at the same place, the next scan brings it back with its plays and likes.
- An album download that hits an unexpected error, or finds no download source set up, now fails at once with the error's reason and tells you, instead of staying "processing" for 2 hours.
- A download asked to carry on a job that was removed meanwhile now stops, instead of running with nothing in Activity to show it.
- Stopping a playlist import while one of its albums is between download sources now stops there: the second source isn't tried, and nothing new appears in Activity for it.
- An album download cancelled or removed just as it starts no longer leaves Lidarr fetching the album anyway, unless another download still wants it. The same goes for a download that starts in Lidarr while a cancel, remove, timeout or stale cleanup is still waiting on Lidarr: Lidarr stops watching the album that download started on, and if Lidarr can't be reached, Kima tries again on its next check. If you removed that download and taking it off Activity then fails (for example a database hiccup), the next check takes it off, instead of it staying on your list.
- An album download that runs past its five-minute limit now stops and shows as failed with the time-out. Time its songs spend waiting for a free download slot doesn't count toward that limit. Before, it kept searching and downloading after the time-out, and Activity could show it running or finishing later.
- When both download sources fail an album, its line in Activity now says why Lidarr couldn't get it ("no sources available", "not in Lidarr" or "failed to start"), as a Lidarr-only download does, instead of the long list of each source's errors.
- Downloading from a Soulseek search stops taking new songs once 200 are waiting their turn, even when many are asked for at once; the tray says to try again when some finish. Clicking a song that is already downloading still answers with that download.
- Cancelling or removing a Soulseek download in Activity now stops it: a running transfer ends and its file doesn't reach your library, and a queued one leaves the line at once and frees its place. Before, the file kept downloading and the song appeared anyway.
- The "clean up stale jobs" button in settings now times a download from when it started, so a download that waited its turn and started a minute ago is no longer failed as stale. A manual Soulseek download still waiting its turn is left alone.
- A Soulseek download request from an app whose artist, title, album or file name isn't text is now refused with "artist, title, album and filename must be text", instead of a server error.
- With Lidarr as your main download source and Soulseek as its fallback, an album Lidarr can't get now goes on to Soulseek in the same Activity line: when Lidarr can't be reached, when every release Lidarr tried failed, when its search found or grabbed nothing, when Lidarr removed the download without importing it, and when Lidarr is turned off with downloads waiting for it. Lidarr stops looking for the album. If Soulseek can't get it either, the download fails once with both reasons. Before, the album failed, or waited for Lidarr to come back, without Soulseek being tried. Cancelling a download or removing the album from Lidarr still just stops it.
- An album also goes on to Soulseek when every release Lidarr tried failed and you've set Kima to leave junk downloads to your own setup.
- An album Lidarr handed to Soulseek that Soulseek couldn't start on, because of a database or Redis fault, now fails at once with both reasons. Before, it showed "Trying Soulseek" for up to 2 hours, then failed with "Download took over 2 hours".
- Retrying a failed album download tries every download source again, in your download source order, as a first download does. Before, a retried album whose first try had already reached Soulseek never fell back to it, and a retry from your library went to Lidarr only. The retry now answers at once, without an error, and Activity shows how it goes, failures included.
- When Lidarr imports an album that Soulseek is also downloading for someone, the Soulseek download stops, the songs it fetched are removed, and that person's download shows as complete. Before, the album could end up with two copies of some songs.
- A library scan while Soulseek is downloading an album no longer marks that download complete from the songs it has fetched so far; it completes when Soulseek finishes.
- When Lidarr takes an album and then the download fails to start, Lidarr stops looking for the album, unless someone else is still waiting for it. If Lidarr can't be reached or refuses at that moment, or when an album goes from Lidarr to Soulseek (even one Lidarr grabbed just then), a download is cancelled just as Lidarr takes its album, or every release of an album has failed, Kima now asks Lidarr again on its next check until it lets go, until someone downloads that album again, or until Lidarr no longer has the album. Before, Lidarr was asked once, and if that failed it kept looking for the album and could fetch it with nothing in Activity to show for it. An album that goes from Lidarr to Soulseek is no longer picked up by Lidarr again for that download, and Kima keeps a note to ask Lidarr to let go even if the server stops just as the album changes hands.
- When Lidarr gives up on an album while its download is still starting, Soulseek now carries that download on once. Before, the download could fail, or Soulseek could search for the album twice.
- When Kima asks Lidarr to let go of a download it is already removing for another reason, the download now counts as let go only once it has left Lidarr's queue. Before, a removal that failed was never asked again, and Lidarr kept the download.
- A download that was waiting for Lidarr now stops Lidarr watching its album when it ends without Lidarr: cancelled, failed on its next try, timed out before it started, or found already in Kima's library while Lidarr doesn't have it. This applies when Lidarr had started watching the album before it went down. Before, Lidarr kept the album wanted and could still download it.
- An album download that fails in Lidarr with no other source to try now stops Lidarr watching the album and takes its download out of Lidarr's queue, unless another download still wants that album. This covers Lidarr's search finding or grabbing nothing, Lidarr removing the download without importing it, and every release Lidarr tried failing (also for one album of a multi-album release while the others are tried again). When Lidarr imports the release as another album and you've left junk to your own setup, Kima stops Lidarr watching the album but leaves the download to your setup. If Lidarr can't be reached, Kima tries again on its next check. Before, Lidarr kept the album watched and could download it again later without Kima tracking it.
- When Kima lets go of an album in Lidarr just as someone starts downloading that same album, Lidarr now keeps watching it for that download. Before, the album could be left unwatched: Lidarr's regular checks for new releases skipped it while the download waited, and once Lidarr had it, it got no later quality upgrades.
- When a playlist import's album goes from Lidarr to Soulseek, Soulseek fetches only the playlist's songs from that album, not the whole album.
- When Kima removes the songs a part-finished Soulseek download fetched, it now leaves any file that a link in your music folder points to elsewhere, such as an artist folder linked to another disk, and logs it. Before, such a file could be deleted. A music folder that is itself a link works as before.
- Cancelling a Soulseek album download in Activity now stops it, including one that took over from Lidarr. The songs it had already fetched are removed, as they are when you stop the import it belongs to.
- When two people wait for the same album and Soulseek has taken over the download for one of them, cancelling the other's download now makes Lidarr stop looking for the album. When Lidarr reports a failed download again for an album Soulseek has taken over, Lidarr no longer starts a new search for it.
- If Kima can't record a Lidarr album download right after Lidarr takes it, the download fails and Lidarr stops looking for the album, instead of fetching it with nothing in Activity to show for it.
- An album download that took over from Lidarr and then ran past its five-minute limit now shows both reasons: why Lidarr couldn't get it, and Soulseek's time-out.
- Cancelling an album download in Activity after it has already hit its five-minute limit now shows it as cancelled instead of timed out and does not count it as failed, and its songs are removed before the stop is reported. A cancel or a week's end now waits for the running album download to finish clearing up before it answers.
- A download waiting for Lidarr now says why in its status (for example "waiting for lidarr: lidarr unavailable (http 503)", or "lidarr is paused: lidarr did not answer"), and a download that fails to start because Lidarr is down reads "lidarr not answering" instead of "failed to start". The reason shows no server address.
- Asking again for an album partly downloaded from Soulseek no longer deletes songs already in your library. When the new attempt comes up short, only the songs it added are removed. A song it downloaded again over one you had stays, with the new copy.
- For app makers: a request with a field of the wrong type (a number where text is expected, a list where one value is, or a query parameter sent twice) is now refused with 400 `{"error":"Invalid request"}`, or the field's own message, instead of a server error or a silent misreading. A Lidarr webhook event whose type is not text is refused the same way and nothing is stored. A device link with a device name that is not text still links, named "Mobile Device".
- A playlist import that Kima can't start now shows once in notifications, with the playlist's name and why, and the reason also shows under the start button. Before, it showed twice.
- An "import now" of a playlist link that Kima can't queue now fails at once and says why, on the button and once in notifications, so trying the link again starts a new import. Before, it waited 30 minutes before failing, and trying again followed the stuck import.
- Pressing "import now" twice on one playlist link, or importing it from two tabs at once, starts one import, not two. Both follow the same import, and a failure is told once.
- A playlist import that fails during a brief database fault now always tells you in notifications. Before, it could be marked failed with no notice.
- A playlist import that fails just as the server stops or restarts now still tells you in notifications, a few minutes later. Before, the notice could be lost.
- One stuck playlist import that Kima can't recover no longer stops it from recovering your other stuck imports, and a fault while checking stuck Discover batches no longer stops stuck playlist imports from being recovered.
- One stuck Discover batch that Kima can't recover no longer stops it from closing your other stuck Discover batches, so their Discover pages stop showing a download in progress.
- Cleaning up stale jobs in settings no longer fails a playlist import that is still getting its songs, or one waiting its turn behind another import. Before, any import started over two hours ago was failed; now only one with no progress for two hours is.
- Cleaning up stale jobs in settings no longer reports the whole cleanup as failed when part of it fails, such as one playlist import or Discover week it can't clean up. It reports what the rest cleaned up, and the part that failed is left for the next cleanup.
- Cleaning up stale jobs in settings no longer ends a Discover week whose downloads are still arriving: a week is cleaned up only after an hour with no new download or scan work, not an hour after it was made. Its count of cleaned-up batches now leaves out a week it couldn't end and one that finished first, and a week that gets new work while the cleanup runs is kept.
- Cancelling a Discover week no longer leaves its downloads showing as running when Kima hits a fault part-way. Cancel again to finish it.
- A Discover week that runs out of time no longer leaves its downloads open if Kima hits a fault while stopping them. The week stays running and is ended on the next check.
- A Discover week whose downloads took a while is no longer failed with "scan timed out" just as its scan starts, so its playlist is built from the albums that arrived. Its scan now gets its full 30 minutes, counted from when it began.
- A Discover week waiting on its scan no longer starts a library scan every two minutes after a brief database fault, and a week that ended while its scan was being re-asked keeps the reason it ended.
- A Discover week that two parts of Kima end at the same moment is ended once, so it no longer queues a scan or counts an album as unavailable for a week that was already over.
- A Discover week that times out, is cleaned up or is cancelled now ends straight away on the page and removes its unused Discover artists from Lidarr, as a week whose downloads all failed already did.
- A playlist import that fails or is cancelled while Lidarr can't be reached now stops its downloads in Lidarr once Lidarr is back. Before, Lidarr could keep the album watched and download it anyway. A failed import that matched no songs then stays on your imports list as failed, where it would have disappeared.
- A playlist import that fails or is cancelled during a brief database or Redis fault no longer keeps showing as downloading on its page. Before, the page could keep spinning for up to a day.
- Removing a download while Lidarr can't be reached now keeps it on your downloads list, still running, until Kima has stopped it in Lidarr once Lidarr is back; a remove you make meanwhile waits too. Before, the row left the list while Lidarr kept the album watched and downloaded it, and nothing ever asked Lidarr to let go.
- If a download you removed completed or failed on its own while Lidarr was unreachable, Kima still asks Lidarr to let go of it once Lidarr is back, and clears it off your list then. This holds too for a download that completed or failed in the moment Kima was asking Lidarr, and for one older than the 30 days Kima keeps finished downloads. Before, such a download was forgotten the moment it ended, and Lidarr kept the album watched forever.
- Cancelling a Discover week while Lidarr can't be reached now keeps its running download on your downloads list, still running, until Kima has stopped it in Lidarr once Lidarr is back. A download you had already removed from that week still comes off your list then, rather than staying on it as cancelled. So does one you remove while the cancel, or a week's timeout, is still waiting on Lidarr. Until Lidarr has let go, the week's clear-up leaves that download's album and artist in place too, even once the week is older than the 60 days Kima keeps finished weeks, or when Lidarr refuses the stop while the clear-up is removing that download. Before, the row showed as cancelled while Lidarr kept the album watched and fetched it, with nothing ever asking Lidarr to let go.
- Asking Kima for an album again while an earlier remove of it is still owed at Lidarr now revokes that remove and the download carries on. Before, the download carried on meanwhile, but the owed remove later took it off your list and out of Lidarr anyway. A remove you make in the same moment as asking again still stands. Asking again just as Kima gets Lidarr to let go of that download no longer takes it off your list: it stays there as cancelled. Before, it could vanish from the list, or show as still downloading with nothing fetching it until the stuck-download check failed it.
- An album you ask for again after its removed download failed starts clean: the failed download's owed remove no longer applies to the new one. Before, asking again during a Lidarr outage got the new download taken off your list by the old remove too.
- Clearing the downloads list no longer counts a row twice while an earlier removal of it is still being tidied up, and deleting such a row again answers that it wasn't deleted rather than pretending it came off a second time.
- A playlist import that fails now stops its downloads in Lidarr. Before, an import that failed after matching songs, or during a brief database fault, could keep downloading albums for up to two hours.
- Retrying a failed Discover download in Activity in the minute after the week's last download failed no longer ends the week under it. The week now waits for the retried download and builds its playlist with it, instead of calling the week failed or missing the album from its playlist.
- A retried Discover download in an older week no longer gets failed as a timeout at the next sweep seconds after it started. The stuck-week check now counts from the most recent download in the week, not from when the week began; its hard two-hour limit is unchanged.
- A failed Discover download can no longer be retried from Activity once its week has ended. It says to retry the week's unavailable albums from the Discover page instead, so the album is not downloaded into a week that is already over. A retry made just as its week is being cancelled or timing out is stopped with the week, instead of downloading after the week has ended.
- Retrying a Discover week's unavailable albums from the Discover page no longer rewrites the week's album counts after the week is cancelled or times out, and cancelling or timing out such a week now stops the album the retry is fetching. The same now holds for a Discover album retried from the notification tray, and for one Soulseek takes over after Lidarr gives up on it: when the week ends, is cancelled or times out, that download stops too. A failure to save those counts, or to end the week after the retry crashes, is now logged.
- Cancelling a Discover week now confirms it even if Kima briefly can't reach its work queue. Before, the page reported a failure though the week and its downloads were already cancelled, and pressing cancel again said there was nothing to cancel.
- A playlist import no longer reports a failed album, or counts a failed download, for an album you cancel from the tray while it is starting, or for the tracks of an import you stopped. An album that runs out of time still counts as failed.
- An album Kima had asked Lidarr to stop watching, and a download wanted it again meanwhile, now stays watched even when Lidarr was slow to answer the stop request.
- A download whose search finished but whose album was deleted in Lidarr no longer stays stuck processing and blocks the other waiting downloads: it moves on to Soulseek or fails as "not in Lidarr". One download's search check failing no longer stops the other downloads being checked, and a download whose search status can't be read for 15 minutes moves on to Soulseek or fails as "Lidarr not answering" instead of waiting forever.
- A Lidarr address that reaches something other than Lidarr (a proxy with no route to it) is now reported as such, and no longer makes downloads or Discover albums look removed. A refused API key is now named as such in the connection test.
- A misrouted reverse proxy, or a Lidarr reply that does not list the album, no longer makes a stop or release look settled while Lidarr still watches the album: Kima counts an album let go only when Lidarr lists it unmonitored, or answers an error and then says it no longer has it.
- A download that finishes because another download already brought the album in now stops Lidarr watching that album, unless Lidarr already has every track of it. If Kima is stopped before it can tell Lidarr, it tells Lidarr later, and one download whose check goes wrong no longer stops the others being checked.
- The first-scan page and the sync button no longer wait forever on a scan the server forgot or cannot report on: a server that stops answering mid-scan reads as lost touch, not as a failed scan, the page and button keep checking and finish when it answers, a start the server did not answer is tried again, and skipping no longer sends you home twice. A scan that fails is reported once, after its last try (one the server gave up on as stalled included), not on every try. A failed scan now reaches the person who started it, whatever started it, and the admins (one an automatic scan failed included); a person who is not an admin sees a plain message, not the error. Every scan waits for the one-time move of the old Soulseek folder, which now runs once at a time. A notice the server can't take while it is down is sent again once it answers, and a sign-out or a new sign-in drops notices still waiting.
- A past Discover pick stays out of new weeks for the months set under album exclusion in your Discover settings; 0 means none. Before, a pick from a recent week also stayed out for about a month whatever the setting.
- Saving a mix as a playlist twice at once (a double click, or two tabs) now answers the already-saved reply instead of an error.
- The radio's decade station for the 0s now plays songs from years 1-9 only, no longer 2000s songs, and no decade station or era mix includes albums whose year is 0.
- The lock screen shows the same position and length as the progress bar: it updates on pause, seek, play and a new song, multi-file audiobooks no longer jump between the file's time and the book's, and a saved audiobook or podcast position reaches it at once. Its fallback words are lowercase like the rest of the app. A skip pressed just before "next" no longer seeks the new song, and a song with no artist name now reads "unknown artist" on the TV bar, as on the other players.
- A show whose feed lists an episode twice now shows the right episode count.
- A page opened at a LAN, Tailscale or proxied address now works when `ALLOWED_ORIGINS` names other origins, instead of failing with a server error. Signing in at a domain behind a reverse proxy now works with `ALLOWED_ORIGINS` set, and an `ALLOWED_ORIGINS=` left blank counts as unset.
- Subsonic share links and hls playlists now carry the address you reached Kima at, not its internal address. `/rest/hls.m3u8` now answers, with a valid playlist for a song you can play (an unknown song is a "song not found" error), and a song that isn't an MP3 streams as an MP3 there. Subsonic apps now see the right file type for AAC (m4a), Ogg Vorbis and WAV songs, and asking for an AAC song as m4a plays it as it is instead of transcoding. Monkey's Audio, WMA, WavPack and DSF songs the scan could not name a codec for, which showed as MP3, now list by their real file type, and asking for a Monkey's Audio song as ape plays it as it is. Monkey's Audio, float WAV and AIFF, and DSF songs count as lossless when Kima picks the best copy of a song, songs already in the library included. FLAC in an Ogg file lists as Ogg. A lossy (hybrid) WavPack song stops counting as lossless: new ones when scanned, ones already in the library over the next scans (up to 5000 a scan). A file named .wav that holds no WAV audio is listed as a scan error instead of a playable song, an emptied file is marked unreadable, a file whose size changed is read again even if its date did not, and an unreadable song is no longer reported again on every scan; when a good copy of it comes back, even with its old date and size, it plays again after the next scan.
- Soulseek retries for songs a playlist import couldn't find now show in Activity and download history, the import asks for one library scan when its last song settles, and pressing "retry all" twice no longer starts the same search twice.
- The Discover artist page no longer keeps an empty tags or similar-artists list for a day when MusicBrainz, ListenBrainz or Deezer failed to answer; it looks them up again on the next visit. It also loads faster, waiting for its slowest source rather than all of them in turn.
- Playing an artist from the library page now plays every owned album, newest first, instead of only the first album. The artist page and the library page play the same queue, ordered by album year (a year you edited counts), then title, with a fixed order for ties. Songs whose file is missing or unreadable are no longer queued, an edited song title and track number now show in the queue, an artist page with no owned album shows no play or shuffle, and a failed play or shuffle (artist, album or library) now shows in the notification tray.
- A Subsonic app that changes a playlist with a song that was just removed from the library now gets a song-not-found reply instead of an error, and the bookmarks list is always oldest first.
- Soulseek search results no longer jump back to the first page as new results stream in; the pages you have scrolled to stay open.
- Counts of a thousand or more now show thousands separators in the stats, audiobook, playlist, queue and Soulseek views (10,000 tracks), and a count of 1 reads singular everywhere it was wrong.
- The share popover and the vibe map's track menu now close on Escape and on a keyboard click elsewhere.

## [1.13.0] - 2026-11-20

> [!IMPORTANT]
> ### Upgrading to 1.13
> - **Your play history is rewritten and checked once on first start.** This adds a short wait on a very large history (hundreds of thousands of plays).
> - **Covers get a one-time pass after start.** Kima versions every stored cover so a changed picture is fetched fresh, and moves album covers from the top of the covers folder into an `albums` folder inside it. Pictures already shown keep working while it runs.
> - **Run a library scan after upgrading** so Subsonic apps see each song's real bitrate. A song already in your library shows its genres in vote order the next time its genres are written; until then they show in name order.
> - **`/api/metrics` is admin-only.** A metrics scraper needs an admin's app key; a member's key is now refused.
> - **Subsonic apps can no longer manage accounts** (see Removed).
> - **Two-factor recovery codes are now 16 characters.** Older 8-character codes keep working until you make new ones.

### Added

- **Two-factor recovery from settings.** You can turn two-factor sign-in off with a recovery code if you have lost your authenticator, and make a new set of recovery codes without turning it off; the old codes stop working.
- **An admin can turn off two-factor sign-in for someone locked out**, from the users list. That person is signed out on every device.
- **The what's new window asks you to star Kima on GitHub**, with a link in its header that stays in view whichever page of it you open. The window is wide again for every release.

### Changed

- **The image's PostgreSQL is fixed at 16.16.** It used to take whatever 16.x was current when the image was built, so two builds of one release could carry different versions. Every build now carries 16.16, a minor update on the same data, with nothing to do on upgrade.
- **Your listening history survives when a song leaves the library.** When the same recording is on another album in your library, for example a deluxe edition, its plays, your like and its spots in your playlists move to that copy. When no copy is left, its plays stay in your stats under the song's name, and return to the song if it comes back.
- **On a phone, the what's new window opens on the release's summary**, above its list, instead of on the list alone.
- **Saving settings reloads only what changed.** Changing one setting no longer drops the Soulseek connection or reloads Lidarr, Audiobookshelf and fanart; each reloads only when its own settings change, and turning Audiobookshelf on or off takes effect at once.
- **Saving Lidarr settings sets up its webhook only when something changed.** The webhook is set up again only when Lidarr's on-switch, address or key changed; a broken link is still repaired at the next health check. Soulseek now also reconnects when it is switched on or off.
- **Playlists mark songs that can't play.** A playlist keeps listing a song whose file went missing or unreadable, or that now sits only in Discover, marked "unavailable"; play, shuffle and add to queue skip it, and the play buttons hide when nothing in the playlist can play. Adding such a song to a playlist is refused.
- **A playlist can list a song more than once.** Importing a playlist or M3U file, or building one in a Subsonic app, keeps both copies of a song the source lists twice, each where the source has it, and removing a song on the playlist page takes out only that row. Playing one of the copies marks only that row as playing, and the next song follows on from it. Adding a song that is already there asks "add again" or "skip"; adding several when some are already there offers "add all" or "add new ones".
- **Imported songs that turn up later go into their place.** A song from an import that was still waiting goes into its place in the playlist when it turns up, instead of at the end. A refresh finds waiting songs the way a library scan does (a title with a version suffix, a song on a compilation), fills each one even when the same song is already in the playlist, and never brings back a waiting song you removed. One playlist that fails during a library scan no longer stops the others being filled, and changing a playlist's songs from a Subsonic app keeps the waiting songs in their places.
- **The stats page counts only your library.** Plays of Discover songs are left out of every number on the stats page, and the play sources chart shows library and Subsonic apps only. A Discover album you liked moves to your library, so its plays, earlier ones included, count from then on. The "discover, kept" segment and the keep-rate line are gone.
- **Recently listened counts real listens.** The row counts a song you listened to, not every repeat or skip, and fills up whenever you have listened to enough different artists. Most played songs with the same count list the one played most recently first.
- **Popular songs match across apps.** Subsonic top songs and the artist page's popular songs now come in the same order, and Subsonic ranks them by your own plays instead of everyone's. A slow or unreachable ListenBrainz, Deezer or MusicBrainz no longer slows the artist page: it answers from your library and your plays instead.
- **Song status shows pending at once.** Retrying failed songs, restarting enrichment or rebuilding vectors now shows each song as pending straight away, and a song whose file went missing shows one error: "file missing from the library; a scan that finds it again re-opens this record".
- **Subsonic stars songs only.** Starring an album or artist from a Subsonic app now answers an error saying it isn't supported, instead of a star Kima never kept; a star or unstar with no id answers a missing-parameter error. Starring many songs at once is faster.
- **A Subsonic share holds one item.** A Subsonic app that asks to share several items at once is now told a share holds one item, instead of Kima quietly sharing only the first.
- **Two-factor codes are easier to type and harder to guess.** New recovery codes are 16 characters long, codes can be pasted with spaces or dashes in any case, and an authenticator code is accepted for one 30-second step either side, down from two. Setup keeps its secret on the server, so turning it on always uses the secret your authenticator scanned; setup expires after 10 minutes. Turning two-factor on or off and making new recovery codes are written to the server log with the account.
- **Passwords over 72 characters are refused.** Before, everything past the 72nd character was silently ignored. Usernames are trimmed of surrounding spaces when an account is created and when signing in, a blank username is refused, and admins creating an account get the same username length rule as onboarding.

### Removed

- **Subsonic apps no longer manage accounts.** Changing a password or creating, editing or deleting users from a Subsonic app now answers "not supported"; manage accounts in the web app. Looking up users still works.

### Fixed

#### Library and listening history

- **A song replaced by another copy keeps its history.** Its plays, your like, its spots in your playlists and saved queue, and its share links move to the best copy in your library: one that plays first, then lossless, then higher bitrate. A damaged copy still gets them, and the playlist shows it as unavailable until the file is fixed. A song ripped again with different track or disc numbers is matched by its recording.
- **Deleting music cleans up after it.** Deleting a song, album, artist or playlist removes its share links. An album left with no songs is removed, artist counts update at once, and Discover's records for those songs go too. Kima removes the library entries first and the files after, so a failed delete no longer leaves entries without their files.
- **A library scan can no longer lose a song it is adding.** A song filed into an album at the moment that album was being removed as empty used to be deleted with it.
- **The nightly data check no longer stops when a placeholder artist holds an album the real artist already has.** The two copies are merged, keeping their plays, likes and spots in playlists, and Discover's record of that artist's albums is kept, so they aren't suggested or downloaded again.
- **A library scan no longer waits on, or upsets, the check for plays that never really started.** A song replaced while that check runs is removed on the next scan instead, and a play reported for a song a scan is removing is refused cleanly instead of being recorded and then lost.
- **A library scan that finds files gone or back, or an enrichment restart, no longer fails when enrichment is busy**; it tries once more.
- **Artist counts stay current.** Library scans recount only the artists whose songs were added, changed, lost or brought back, and an artist whose songs change during a recount is counted again right after. An admin's recount asked while one runs is queued and runs once more, its progress reaches 100% even when some artists fail (the log says how many, and logs progress every 500 artists), and it says which pass it is on.
- **Recently added keeps its order after a rescan.** Recently added, and the newest-albums list in Subsonic apps, order by when an album first arrived, so a rescan no longer moves an album back to the top. An album re-filed under another artist or merged with its twin keeps the time it first arrived.
- **Albums and artists with nothing to play leave the library lists.** An album whose every song is missing or could not be read, and an artist with no album that plays, no longer show in the album and artist lists, search, recently added, a genre's artists, an artist's albums or among similar artists in your library, on the web and in Subsonic apps. Album and song counts count only songs that play. They come back when a file does.
- **Similar artists show as in your library as soon as they are**, not up to a day later.
- **A library scan finishes even when recovering old plays fails.** It still removes songs that are gone and refreshes what apps see, and moving an artist's album credit, or an album's MusicBrainz id, while another change touches it no longer fails.
- **Apps and search refresh straight away after a scan or clean-up removes empty albums or artists.**
- **Search results update as soon as songs go missing** or a liked Discover album joins the library, instead of up to five minutes later.
- **A played song that has left the library no longer shows under a Discover-only artist of the same name.**
- **Links no longer break when an id contains `/`, `?` or `#`,** anywhere in the web app.

#### Playback and the saved queue

- **Seeking in a song a player has cached checks the file is the same one first.** If it changed, the whole song is sent instead of a piece of the new file, and a player that asks with a weak entity tag gets "not modified" when nothing changed. A browser that asks whether a song changed since it last fetched it now gets "not modified" instead of the whole file again.
- **A live playback report with a blank or malformed position or length is refused** instead of being saved as a wrong place.
- **A saved queue shows the right song and place.** Reopening the web player, the iOS app or a Subsonic app names the queue's current song and its place, even when entries were dropped, replaced or can't play, and the place never points past the end. A save that names a song the queue lacks is ignored, and a place that is negative or not a whole number is refused. A queue holding the same song twice keeps its position only on the right copy and is no longer saved one song short when a song is removed at the same moment. A player that saves only the song it is on lands on that song's place.
- **Songs that can't play stay in the saved queue, hidden.** A song whose file is missing or unreadable is kept and comes back when the file is fixed. When it is the current song, the song shown in its place starts from the beginning and your place in the hidden song is kept. Discover songs, and songs a library scan has removed or is removing, are never kept; when the current song is removed the queue moves on to the next one. A song or episode Kima no longer has is cleared from the saved queue, and the queue shows each song's current title and details.
- **Saving a queue behaves the same from every app.**
  - Starting a new queue or moving to another song from the web or the iOS app resets a Subsonic app's resume point to the start of the song; saving the queue you are already on keeps it.
  - A Subsonic save with no current song, an empty one, or songs but no index starts from the first song; one that names a current song but sends no songs clears the queue.
  - A Subsonic app that saves a current song or place that does not exist, or one that is not a whole number, gets an error instead of a wrong save. A very large position no longer fails.
  - The admin's queue length limit applies to Subsonic and web saves alike, as it stands when the save lands.
  - Saving your place in a book or podcast episode no longer wipes your music queue, and a save with a malformed song, audiobook or episode id is refused.
  - A queue saved from the web shows Kima as the app that saved it, and clearing playback waits its turn behind a save in progress.
- **Playback follows you between devices without overwriting newer state.** A device that finds a saved item gone plays on with what it has instead of stopping, and a tab you come back to checks your other devices at once and sends any change it had not saved. An older or late save never replaces a newer change, a failed save is sent again with a pause between tries, and a change made as you close or hide the tab is still saved. Following no longer depends on this device's clock, a queue changed on another device follows while the same song plays, and a removed audiobook or episode is no longer asked for again and again. The player no longer saves the same playback twice when the server is slow to answer.
- **Play and pause buttons act on what is playing.** The play icon on a song row turns to pause while that song plays, pressing it pauses, and play resumes from the same point instead of starting the list again; a double click never pauses. The big play button on an album, artist, mix, playlist or Discover page resumes music started from that page, also after a reload, on another device and with songs added by add to queue or play next. A song of that album started from elsewhere leaves the button saying play, and two artists with the same name no longer both show as playing.
- **The queue plays what it shows.** Removing, moving or replacing the next song in a song's last 30 seconds plays the song the queue shows next, and a one-song repeat plays without a gap. Clicking a song in the queue panel jumps to it without rebuilding the queue or changing the shuffle order, starting a list at a place it does not have plays it from the top, and the buttons on a song row act on the list as it is now.
- **The web player skips songs whose file can't be read.** It answers "not available" instead of stalling, and such songs are no longer prepared ahead of play. Discover songs still play. A saved playback quality Kima doesn't know plays the original.
- **An empty audio file answers "not found"** even when the player already holds a cached copy.

#### Playlists and imports

- **Creating a playlist makes one playlist** even if you retry after the first answer was lost, from the sidebar, the playlists page or the add dialog. A retry with a different name or visibility makes that playlist.
- **The add-to-playlist dialog says what went wrong.** It says when your playlists couldn't be loaded and lets you try again, and stays open with, for example, "1 song couldn't be added". If a new playlist was made but adding to it failed, trying again adds to that playlist. It opens with an empty name, can't be closed while songs are being added, and Enter no longer makes a nameless playlist, two on a double press, or submits a name still being typed with an input method. An add that gets no answer ends after 30 seconds. After reopening, an earlier add no longer blocks the new one, and the playlist page refreshes once after adding songs.
- **Playlists show only what they need to.** A playlist's songs no longer carry their file paths or analysis details, and other people's public playlists no longer carry the owner id or mix and Spotify links.
- **Saving a mix as a playlist no longer makes an empty one** when its songs have gone from the library. A mix card counts only the songs that still play, and offers no save when none are left.
- **Imports pick only songs that play.** Importing from a link or an M3U file, and the weekly Discover playlist, no longer pick a song whose file is missing or unreadable, and an import no longer adds a Discover song to a playlist.
- **Import counts stay right.** An import builds its playlist once, even when a scan and a progress check finish together, and a cancelled import makes no playlist. A song you dismiss from the waiting list comes off the total, stays out of the playlist and is not added back by a scan. Songs found later raise the matched count, a late failure no longer resets the counts, and an open import page updates as songs are found or dismissed. An import whose download ran out of sources finishes at once instead of waiting out its 10-minute timeout.
- **An import that timed out or was cleaned up as stale shows as failed** on its open import page instead of spinning, sends an "import failed" notification and stops its downloads, in Kima and in Lidarr. One that had already finished keeps its result.
- **Cancelling an import, or an import failing, stops its downloads in Lidarr too** and takes them off its queue, unless another download of yours still needs the same album (even one Lidarr hasn't picked up yet). One Lidarr error no longer leaves the rest running, and a stopped import starts no new downloads from searches already under way.
- **Cancelling an import at the moment it finishes no longer throws away the finished import**, and an import you stop, or one that fails, starts no more downloads, even while a search for it is already under way.
- **A cancelled import no longer lingers in your imports list** when its cleanup stopped part-way; Kima finishes the cleanup within about 10 minutes.
- **An import that can't be set up fails straight away** with the reason on the import page, instead of waiting on a job that never starts.
- **An import whose library scan never finishes fails 30 minutes after the scan first began**, however often the scan is asked for again, instead of waiting on indefinitely.
- **Playlist import finds the right songs.** All of an artist's songs are looked at, not only the first 50, and a song or artist you renamed is found by the name you gave it. A line no longer imports a longer title that only contains its words ("Love" no longer brings in "Love Me Do") or a longer-named artist's song, while a featured artist or a remaster note still matches. Edition notes like "- Remastered 2011" are cut from titles when matching, but a title such as "- Live and Let Die" or "Song - Stereotype" is kept whole. Credits joined with "&", "/" or brackets match by their names.
- **M3U files are read the way music players read them.** Encoded, `file://` and relative paths, backslashes, differences in capital letters, and files saved by a Mac or in an older encoding all find the song, and a song at the top of your music folder is found by its file name. A line that matches only by file name must agree on both artist and title when it gives both, a path that fits more than one song equally well is skipped (the song whose folders agree most wins, as in Navidrome), and a file that matches nothing makes no empty playlist. Long files import faster, and the upload form says in plain words when a file is too large, isn't a playlist, isn't text, has too many songs, or sends its name twice.
- **A song removed while it is being added to a playlist is reported as not added,** instead of an error.
- **A cancelled playlist import stays cancelled** when its downloads finish later, and songs an import matched by title or ISRC no longer show as both found and still waiting.
- **Retrying a waiting playlist song says why it failed:** Soulseek has no files for it, or Soulseek is not answering. Retry all says which songs Soulseek had no files for, or that Soulseek is not answering.
- **A playlist import that hits an error after it was cancelled, finished or already reported failed** keeps that state and sends no second notice, and an import finished elsewhere no longer starts a library scan. An import whose library scan could not be queued goes back to waiting and tries again.

#### Subsonic apps

- **`getAlbumList2` answers correctly however an app capitalises it.** So do `search3`, `getSimilarSongs2`, `getIndexes`, `getStarred2` and `getArtistInfo2`, and a call ending in `.VIEW` in capitals is answered instead of called not implemented.
- **Subsonic apps can no longer reach a song that does not play.** Streaming, downloading, looking up, bookmarking or adding to a playlist a Discover suggestion, a missing song or one that could not be read answers "not found"; starring or rating one is skipped; lyrics, bookmarks and the now-playing list leave them out; and a scrobble of one is not counted. A song that can't be read answers a clean error, and an empty file answers "not found".
- **Subsonic playlists and the saved queue show only songs that play.** Such songs are left out of a playlist's songs, count and length, and out of the queue an app resumes, which then resumes at the next song. They stay in the playlist and come back when their file does, and an app saving the playlist keeps them.
- **Genres follow your library.** A song shows its own genre tags, most-voted first, falling back to its album's genres; filtering songs by genre and the genre list's song counts use those tags. Albums show the album's own genres, falling back to the artist's, and album lists by genre are unchanged. Genre filters match exactly ("rock" no longer lists "punk rock"; Kima radio and stations keep their broader match), the OpenSubsonic genre list holds every genre shown, genre counts match the songs you can play, and songs in playlists and shares show their genre.
- **Years, genres and pictures you set reach Subsonic apps.** An album shows your year edit first, then the original release year, in album lists, year filters, random songs and sorting. Year and genre edits or resets, and those filled in by identification or enrichment, show once the edit or enrichment finishes, and an artist's genre edit or reset is picked up. An artist picture you set shows in artist lists, the artist page, search, artist info and cover art, and an emptied picture of your own falls back to the found one. Setting, clearing or resetting a picture or cover, or Kima finding a new one, makes apps fetch their lists again, and an image address is sent only when it is a real web address, podcasts included.
- **Subsonic apps see changes when they happen.** Apps pick up changes made just before a restart, deletions, albums moved between Discover and your library, and an artist re-run that removes shown genres; scans that only touch Discover no longer make them refresh. On a server not set to UTC the library change time is no longer hours off. Playlists carry when they were made and last changed, and adding, removing or replacing songs moves the change time.
- **Search follows the names you see.** Searching on the web and in Subsonic apps finds songs, albums and artists by the title or name you gave them as well as the one in the file, and accented letters find the right songs. Results list albums and artists in the order of the names shown, album results carry their added date, song count and length, search3 artists carry their edited name and album count, and older clients using search2 or search get answers as the Subsonic spec describes. Paging no longer repeats rows, and genre and starred lists keep a stable order when items tie.
- **Lyrics, imports and artist lists use the names you see.** Lyrics and playlist imports find songs by the title you gave them and come from the matching song that has lyrics, accented titles match, artist album counts agree across every artist list and count only albums with a song that plays, artists with none are left out, and artist indexes file accented names under their letter.
- **Subsonic apps see each song's real bitrate,** and lossless files (ALAC, WAV, AIFF, WavPack, Monkey's Audio and others) no longer show 192 or 256 kbps. Choosing the best copy of a song, and deciding whether to stream the original or transcode, use it too.
- **Subsonic requests behave as apps expect.** A parameter repeated that the protocol sends once (a second `id` on `getSong`, `getAlbum`, `getLyrics` and the rest) answers for the first value. Apps see when an album was added. A playlist update with an empty name no longer blanks the name, and a garbled or repeated song position no longer removes the wrong song. A scrobble dated in the future, or with a time that can't be read, counts as played now, and several scrobbles sent at once are each counted.
- **Subsonic shares keep their expiry and say what they hold.** A share made with an expiry now lapses when it should, and one too large to be a date is refused. The app is told when the share was made, when it expires, how often it was opened and which songs it holds. A link you already had keeps its expiry.
- **Older Subsonic apps see albums as folders** in the original album list, as the protocol has it, and the saved play queue shows an album title you edited.

#### Sharing

- **Share links offer only songs that play.** A share can't be made for a Discover suggestion, a song whose file is missing or unreadable, or an album with none of its songs playing. A share to such a song answers as deleted, and an album or playlist share lists and plays only the songs that play.
- **A share link shows only its own covers.** Any valid share link could fetch any cover stored in Kima; now it serves only the covers of what it shares. A shared playlist with many songs opens without its covers counting against the limit for opening shared links.
- **A share's visit count counts each time the share is opened.** Subsonic apps show it as the share's visit count; playing or seeking a shared song doesn't change it.
- **A shared link that won't open says why.** Not found, expired and too many tries each get their own message, leaving a shared page stops its music, and a song that stops playing says the real reason. Shared audio is not kept by the browser, and a file that fails partway ends the stream instead of leaving the listener hanging.
- **A shared link shows its cover when pasted into a chat app**, and chat apps see whether it is a song, album or playlist.

#### Discover

- **Discover counts only albums in your library as already owned.** An album that is itself in Discover no longer stops Discover suggesting it, a liked suggestion plays from your library copy, and deleting, pruning or clearing an album updates the check at once.
- **Discover tells apart artists who share a name.** Recommendations, songs, downloads and tiers of a different artist with the same name no longer show on your Discover cards or hide a suggestion as owned. Cleanup, like and unlike, holding albums for a running batch and checking the library before deleting files match the artist and album by MusicBrainz id, and by name only when an id is missing. In Lidarr, keeping an album takes Discover's tag off only the artist that owns it, liking finds the right artist even without a stored Lidarr id and keeps the album even if Lidarr can't be reached, and a same-name artist no longer stops Discover clearing one it added. A namesake no longer marks a suggestion as turned up, blocks a library album being identified by sound, or hides an orphaned Discover album from the daily report.
- **Discover's current list finds songs spelt differently.** A suggestion's song is found when its artist or title differs only in accents, case or apostrophes, or when the MusicBrainz artist is the same under another name. Liking, unliking, a scan or an artist id correction shows up in Discover's picks at once.
- **Discover's week shows only songs that play.** A song whose file is missing or unreadable no longer shows; the album's next playable song stands in, and two suggestions with the same album title no longer hide each other's song.
- **Clearing Discover deletes its albums again.** When Lidarr saved a Discover download without MusicBrainz tags, or under a name with accents or marks the files' names lacked, the clear only stopped monitoring it, so it stayed in Discover and on disk. Kima now recognises Discover's albums by the Lidarr record it made. An earlier clear could take Discover's tag off those artists in Lidarr; Kima puts it back on any artist whose albums with files are all Discover's and that no listener has made theirs or is downloading from. An album the clear keeps says why.
- **A long Discover clear no longer reports a failure it didn't have.** The page waits for the clear to finish instead of giving up after 30 seconds. "failed to clear playlist" now shows only when the clear itself failed, with the reason. When the connection drops or a proxy stops waiting first, the tray says there was no answer yet and to refresh to see what the clear did.
- **Clearing Discover no longer waits for Lidarr to remove Discover's artists.** Kima removes them one at a time after the clear answers. With many artists this used to take minutes, so the page could show a failure for a clear that worked. If Lidarr refuses an artist or cannot be reached, admins get one tray row naming each artist and Lidarr's reason, and the next clear tries again.
- **A Discover week whose downloads have all finished no longer waits up to two hours to move on.** If Kima's check after the last download failed once, the week sat at "downloading" until it timed out; the regular check now picks it up within minutes. A stuck playlist import is checked the same way, never alongside a check already running.
- **An album a clear could not delete stays on the Discover page.** It used to vanish once a new week began, while it was still in Discover and on disk. It now shows with the week's suggestions until a clear removes it, or moves it to your library if you liked it. When Discover suggests it again it shows once, and liking or unliking it covers every week it was suggested in.
- **Discover's Lidarr artist clean-ups report a Lidarr they cannot read.** The admin "clean up Lidarr" request and the artist clean-up at the end of each Discover week took a Lidarr that did not answer for one with no Discover artists, so nothing was removed and nothing said why. Both now put the reason in every admin's notification tray, and a dry run answers with the error instead of an empty list. A real clean-up now starts in the background and answers at once instead of timing out on a large Lidarr; what it removed or could not remove shows in the tray.
- **Clearing Discover deletes the albums it fetched instead of keeping them.** An album Discover fetched is deleted even when Lidarr's artist has lost Discover's tag or Lidarr cannot read the tag, since deleting one album never removes its artist. When Lidarr leaves out an album's file count, Kima asks Lidarr for the album's files instead of keeping the artist. When Lidarr no longer has an album and Kima never scanned it, the clear forgets it instead of reporting it every week; if Lidarr has added the album again under a new id, the clear deletes that one. Discover also forgets its downloads of an artist it removes from Lidarr. Files Lidarr no longer tracks stay on disk and appear in your library at the next scan.
- **A Discover clear that was cut off finishes at the next clear.** An album a clear had started on when Kima stopped is deleted the next time Discover is cleared, instead of staying in Lidarr with nothing to clear it.
- **One Discover clear at a time.** A second clear while yours is running is refused with "a clear of your discover is already running", the weekly refresh waits for a running clear instead of failing, and unliking an album while a clear runs asks you to try again once it is done. A clear that fails says whether Kima could not reach Redis or hit a server error.
- **A clear says why it kept an album.** An album Soulseek fetched that Kima has not scanned yet is kept until the next scan, and the next clear deletes it. You're told when an album's download record has no artist name, so Kima can't rule out that it is a listener's own copy and leaves it in Lidarr. A clear also deletes the song records of every week an album was suggested in.
- **Discover shows an album you liked as liked** when an earlier week's suggestion of it is liked and a later week suggested it again.
- **An unavailable album no longer stays listed after an earlier week's suggestion brought it in.** Retrying unavailable albums skips it too.
- **Discover settings keep a slider change made just before you leave.** Going back to activity or to another page within half a second of moving a slider saves it, and moving a second slider straight after the first keeps both changes.
- **A Discover week whose downloads found no songs ends cleanly.** The page stops waiting on it, and Discover's unused artists are still removed from Lidarr.
- **An artist removed from Lidarr stays removed.** When Discover's clean-up, or deleting an artist in Kima, removed an artist while Lidarr was still refreshing it, Lidarr added the artist back and Kima reported it removed anyway. Kima now waits for Lidarr's refresh of that artist to finish before deleting it, and counts the artist removed only once Lidarr no longer has it. If Lidarr is still refreshing it after two minutes, the artist is left in place and the reason is reported; the next clean-up tries again. Deleting an artist in Kima while Lidarr can't be reached now says Lidarr wasn't reached, instead of saying the artist wasn't in Lidarr.
- **Discover starts from the artists you play most**, and no longer suggests an album you kept when its record is gone but a past suggestion still names it.
- **Discover Weekly says generation is temporarily unavailable when it cannot start**, whether Redis is unreachable or its lock was lost, instead of wrongly saying it is already in progress. The weekly job is still queued while Redis is down, library enrichment pauses until Redis is back, a week whose playlist failed can be made again without ending up with none, and a retry that hits an error while starting is marked failed so you can retry it.

#### Downloads and Soulseek

- **A Soulseek download no longer fails when the peer's connection splits the start of the transfer**, and an empty file finishes instead of hanging. Large files no longer fill memory when the disk is slower than the peer, and a peer that sends extra bytes or cuts a transfer short no longer crashes or stalls the download. A transfer that fails because the peer's connection reset says so and puts that peer on cooldown, and a peer that offers a file again after a failed start is accepted instead of ignored. A peer refusing a download the moment it starts no longer crashes the server. A download counts as done only once the whole file is on disk, and a local disk problem no longer puts the peer on cooldown.
- **A Soulseek download that fails or is interrupted leaves no partial file and never removes a good copy already there.** A full or read-only disk stops an album download at once instead of trying peer after peer, and two songs on one album with the same title both download, the second saved as "(2)".
- **Downloads end the same way wherever they're stopped.** A manual Soulseek download puts a "download complete" or "download failed" row in the notification tray. Cancelling a Discover batch stops its downloads already running, cancelling a Discover download no longer marks its album unavailable or counts toward "all downloads failed", and a batch of only cancelled downloads ends as cancelled. A stale download, or clearing and deleting downloads, lets a waiting batch finish, and an empty failure reason still fails the job.
- **Retrying a download is safe.** A failed download stays in the list until its replacement exists, and a replacement that cannot start shows as failed. Retrying twice, or retrying one already downloading, makes one copy, a retry keeps its attempt count and its place in a Discover batch, and a retried Spotify download looks for its files before it is marked done. Retrying a song from activity or a playlist says why it couldn't start (Soulseek unavailable, or no file found). Asking for the same download twice while the first is being set up returns that download.
- **A release radar download that can't start shows as failed and tells you,** and one that already finished is no longer marked failed afterwards.
- **Clearing downloads leaves running ones alone.** A running download can't be dismissed and "clear all" removes only finished and failed ones. A Lidarr outage no longer stops you clearing downloads, retrying an album whose download you dismissed works, clearing or retrying one already gone says so, and a status a download can't have answers an error.
- **Downloads Lidarr is working on are tracked properly.** A Discover download is matched as soon as Lidarr grabs and imports it. A download Lidarr parks tells you once, and Discover and playlist-import downloads post no "waiting in Lidarr" notice. A download held while Lidarr is down resumes once when it comes back, removing an album stops its waiting downloads too, and an album already downloading for someone else no longer stops your own Discover week fetching it.
- **Soulseek reconnects cleanly.** Searches and downloads made while it reconnects say "soulseek is reconnecting, try again in Ns" at once, a dropped connection closing late no longer cuts off the new one, a connection that fails says why, and while Redis is down the connection fails at once with the reason instead of after 30 seconds.
- **Clearing downloads while Discover or an import is still checking them** no longer makes the check miss them or finish early.
- **Downloads left from older versions with the old "exhausted" status show as failed** in download history.
- **Two Lidarr releases failing at the same moment can no longer both use a download's last retry.**

#### Sign-in and accounts

- **A two-factor or recovery code works once.** A code that has signed you in, turned two-factor off or made new recovery codes is refused if sent again, and after signing in with a code, turning two-factor off waits for the next one. Two sign-ins sending the same recovery code at once can't both get in, while two different recovery codes used at once both work. A code is used up only if the change it allows goes through, and a change that cannot finish because the account or server is busy says to try again.
- **Two-factor holds together.** Turning it on while it is on is refused, turning it off resets it fully, and an account whose two-factor secret the server can no longer read is refused at sign-in with a clear message, keeping the secret until the encryption key is restored. Before, an account with two-factor on but no stored secret signed in without a code. Sign-in recognises two-factor prompts and wrong codes from a code the server sends, not from its wording, and a code sent as anything but text is refused.
- **Wrong-password limits count per account.** Wrong guesses at one account no longer lock another whose name differs only by spaces, a right password followed by a refused two-factor step does not count as a wrong guess, and a right password gives back only its own try.
- **A newly created account stays signed in.** Creating an account hands the app the same long-lived sign-in that logging in does, so the web and the iOS app renew the session on their own.
- **A server restart no longer signs you out of the web app.** A busy or restarting server leaves your session alone, and signing in as someone else no longer leaves the earlier account's session behind.
- **Account sign-up and admin password reset answer plainly.** A closed sign-up creates nothing, a sign-up that races another for the same name or for the first account gets a plain answer, and two password changes at the same moment can't both succeed. An `ADMIN_RESET_PASSWORD` shorter than 6 characters logs an error and leaves the admin password as it was.
- **The last admin account can't be deleted,** even when two admins delete each other at the same moment, and deleting an account that is already gone answers not found.
- **Linking a device answers plainly.** A wrong, used or expired code always gets "invalid or expired code", making a new code tells an app still waiting on the old one at once that it is gone, and two codes made at the same moment no longer cause a server error.
- **Changing a password in settings and creating a user apply the 72-character limit** with the same message as sign-up. The create-user form and change password show what is wrong with a new password under the field as you type.

#### Stats, mixes and radio

- **Every count of your plays counts listens.** Repeats and skips of a song fold into one listen everywhere a count is shown or used: the stats page, mixes, the artist page and Subsonic lists, so some numbers may shift slightly. Plays kept from a song that left the library count toward a song with the same recording, or the same title, artist and album, when one is in your library. What you listen to shapes Discover, recommendations and the similar-artists mix even when a song's file has since gone missing, and plays kept from a song that left count toward the artist of the same name there. A kept play finds its song despite differences in letter case, accents or punctuation (Chinese, Japanese and full-width marks included), or under a title you edited, ahead of a better copy with the old title; a compilation's kept plays go only to a Various Artists album, and two artists whose names are in another script no longer share plays.
- **The stats page opens fast with a long history.** With 100,000 plays it opens in about a second instead of ten, very large histories no longer fail to load, and the hour and region details open faster.
- **The check for plays that never really started leaves out Discover plays.** It no longer lists, merges, removes or ignores plays of Discover songs, though a Discover song started right after a library song still shows that the library song was skipped. Long histories are read in pages, and merging or removing waits for plays being recorded.
- **The stats page and the web library count only songs that play.** The shelf, never played, decade, top and key lists, the library sound your listening signature is compared with, the song list, shuffle, an artist's albums and popular songs, and recommended artists leave out Discover suggestions and missing or unreadable songs. The analysis progress bar still counts every library song.
- **Mood mixes remember what they served, per mood.** Saving a mix for one mood no longer makes another forget, two requests at the same moment never give the same songs, and a saved mix drops songs no longer in the library (a replaced file's copy takes their place). Moods and stations no longer move a borderline song in or out from one run to the next, and clearing the mix caches no longer starts two checks of what you already know at once.
- **Genre and decade stations count only songs that play.** A genre or decade shows in the radio row only when enough of its songs play, and the familiar songs your mixes lean towards and the minor-key mix leave out songs that can't play. Random mixes and stations stay fast as the library grows.
- **Songs that could not be read stay out of the vibe map and text search**, the public vibe site and the sound of an artist used for similar artists. The progress counts for the map and moods count only songs that play.
- **A song path needs two songs that play.** A start or end song that is missing, unreadable or in Discover is refused as not found.
- **Recommended artists fill the list.** Artists you already own no longer leave it short, the closest matches across all your top artists come first, and an artist you play most is never recommended back to you. For-you recommendations take a limit between 1 and 50 (10 by default).
- **Vibe lookups refuse songs that don't play.** Mood and similar-song lookups answer not found for a Discover, missing or unreadable song and bad request for a malformed id, a song path with a length that is not a number is refused, and the public vibe site shows covers only for songs that play.
- **Genre search and genre stations go by a song's own genres first.** A song tagged with genres is found by its own tags, and one without is found by its album's. A genre still finds the genres that contain it, so hip hop also finds alternative hip hop.
- **Artist radio for an artist with nothing that plays** still starts, with songs by similar artists.

#### Covers

- **A changed cover shows up without clearing the cache.** The web app and Subsonic apps get the new one; a cover cached by an earlier version can take until that copy expires. Covers load from the cache again, an audiobook's cover is downloaded again only when it changes, Subsonic apps get covers at the size they ask for and outside covers from a short memory, and a cover file that has gone missing answers not-found.
- **Covers are saved whole, in one format.** Downloaded pictures, audiobook covers and cover art read from music files are saved whole or not at all as JPEG, a file that is not a picture is no longer kept, pictures over 20 MB are refused, and half-written files left by a crash are cleaned up. Covers and artist pictures saved by older versions in other formats are converted once, in the background. A picture is turned the right way up and transparent areas become white instead of black. A cover that failed to download is remembered instead of fetched again each time, and leftover smaller copies of removed covers are cleaned up.
- **A cover you set is never overwritten by a background job.** Finding album covers, the image backfill and cover repair leave alone a picture you set while they ran, and the image backfill no longer replaces a picture set while it was downloading or leaves half-written files.
- **Covers sent as `image/jpg`, `image/pjpeg` or `image/x-png` are accepted** as JPEG or PNG.
- **Cover downloads are safer.** A downloaded cover is kept only when it is a plain image type, an Audiobookshelf cover that stalls gives up after ten seconds, cover repair skips an oversized stored file and finds an artist picture whose address already has a version, and removing a book Audiobookshelf no longer lists removes its cached cover.

#### Enrichment

- **Stopping enrichment holds.** Stopping it while a run is in progress keeps it stopped until you start it again, and analyzer reports that name no job are ignored rather than settling songs they weren't about. A fault while pausing, resuming or stopping is reported as a server error, not a bad request.
- **Enrichment keeps going when a similarity step fails.** The failure is logged and the run goes on, sound analysis is no longer offered while sound vectors are off, and stopping the server waits up to 30 seconds for the run in progress, with a log naming the step still running.
- **Song analysis status shows as soon as it starts.** An analysis or sound-vector job shows as processing the moment it is handed out, a fast report is no longer overwritten by a late status write, and re-deciding everything puts the sound-vector status back to pending.
- **Re-running enrichment no longer overwrites a year or genres you set while it ran.**
- **Enrichment failures are counted right.** Two failures at once no longer miscount, the 24-hour alert waits for the song to be set aside, the failures list refuses a type that does not exist, and podcast failures show.
- **Pressing run enrichment while it is stopped finishes every step.**
- **Retry failed gives every failed song a fresh set of tries.**

#### Settings, server and podcasts

- **A settings change is seen at once** by everything that reads settings right after it is saved. Saving no longer waits for Soulseek to reconnect, two saves at the same moment no longer undo each other, and every save while Audiobookshelf is off clears its stored listening progress, telling you in the notification tray if that fails.
- **Setup's Soulseek step switches Soulseek on and off.**
- **An admin notice about an unreadable credential arrives exactly once.** A notice that failed to send is tried again, a field's notices arrive in order so an old one can't outlive the one that clears it, two Kima processes send one notice, not two, and opening the settings page no longer waits for notices.
- **A repeated notification shows once, with the latest event.** A repeat is recognised by its details, however they were stored, and its details and link come from the newest event.
- **Badly formed requests get a plain "invalid request".** The reason goes to the server log instead of the reply. This covers an album year outside 1000–9999, a track number outside 1–9999, values with trailing text or fractions, a blank stats hour, an empty podcast genre or chart category, a device name that is not text, the web song list given one album twice, and malformed sign-in and two-factor requests. A device's name is trimmed and cut to 100 characters however it is linked.
- **The metadata editor saves only what you changed.** Editing a title no longer locks in the album's cover, genres and year, saving with nothing changed just closes it, and clearing a title, name, picture or bio removes your edit. A picture or cover address must be a full http or https address. Changing an album's or artist's MusicBrainz id is saved together with the rest of the edit or not at all, the album editor shows the id, and a saved edit no longer shows an error when a follow-up library update fails.
- **Song search on the web keeps one set of results.** A genre filter fills each page from that genre's songs, and a page past the last match stays empty.
- **Request limits count fairly.** Audiobook listening and album cover searches no longer count against the per-address limit, addresses that only look like the cover routes are counted like any other, a refused stream still counts, a client stuck in a loop can no longer hammer the metrics page, and a full-length audio segment fits the large upload limit.
- **Shutdown is orderly.** If a step of stopping the server fails, the rest still run and it exits with an error, and nothing new starts once it is stopping. Image backfills, artist recounts, album re-filing and audiobook syncs finish their current step first; a re-file cut short tells you to run it again, and starting one while it runs joins it. Long background tasks stop instead of carrying on twice when Redis restarts. Creating a share or deleting an account during another change answers "try again".
- **Audiobook syncs and image backfills are safer.** A sync that could read only part of Audiobookshelf, or where any book failed, no longer removes books it missed, and one unreadable library no longer stops the others. An image backfill is not started twice, shows one count for the whole run, and logs a stopped run as stopped.
- **A podcast episode whose audio address changes is downloaded again** instead of playing the old cached copy, also when the change arrives while the episode is downloading, and a download that fails to save leaves no stray audio file.
- **A podcast episode plays and keeps its place only under its own show,** and a podcast whose refresh couldn't be queued is tried on the next cycle instead of an hour later.
- **New all-in-one installs store text as UTF-8,** so names in any script sort and match correctly. Existing installs keep their database as it is.
- **`LOG_LEVEL` works in any case.** `DEBUG`, `debug` and `Debug` mean the same level, and a value Kima doesn't know logs at the default level with a warning, instead of silencing every log line.
- **The split image no longer logs a Redis error at every start.**
- **The playlists page, the podcast episodes header and the button labels on episode and album song lists are lowercase** like the rest of the app.
- **A podcast refresh that finishes while the queue fails keeps its time,** and a podcast category id that is not a whole number is refused.
- **Podcast episodes you already have pick up the show's later edits** to title, notes, audio link, length, size and date on refresh, and keep your progress. A field the feed leaves out keeps its stored value, a downloaded episode keeps its measured length, and an episode listed twice in a feed counts once. A refresh that fails partway reads the whole feed again next time, so new episodes are no longer missed, and an episode with an unreadable date no longer stops the refresh.

## [1.12.4] - 2026-11-07

### Security

- **A wrong encryption key no longer destroys stored credentials.** Kima keeps a credential it cannot read and treats it as not set, so restoring the right key brings it back, and saving other settings in the meantime loses nothing.
- **A Lidarr webhook secret Kima can no longer read now refuses unsigned events,** and Kima gives Lidarr a new secret by itself on its next health check.
- **Password guessing is capped whatever address a client claims.** Web login and Subsonic each allow 20 wrong passwords per 15 minutes per username, counted separately. App keys and signed-in sessions keep working on a locked account.
- **Linking a device now needs your approval.** A right code no longer hands a device its key by itself: the device waits while you approve or deny it on the link page, which shows its name. A guessed code gets nothing.
- **A shared link now shows only what the share page needs.** Playlist and track shares now return a short, named list of fields instead of whole database rows.
- **A pasted music link must really be on the music site.** Links have to be http or https on a supported site or one of its subdomains, on every import path, and the downloader's catch-all fallback is off.
- **A link pasted without https:// says so.** The import page and the browse page's paste box now answer "Paste the full link, starting with https://" instead of a generic error.
- **A Soulseek file name can only point inside the downloads folder.** With slskd, a name that would lead outside it now fails that download, which names the peer, and Kima tries the next source.

### Removed

- **Bandcamp links can't be imported any more.** The downloader stopped being able to read Bandcamp pages, so these imports were failing anyway.

## [1.12.3] - 2026-11-04

### Fixed

- **Linked songs and folders scan.** Scans follow symbolic links ([#248](https://github.com/Chevron7Locked/kima-hub/issues/248)). A broken link's songs go like any missing file, and Kima won't delete music in a linked folder outside your music folder. The linked files must be reachable inside the container.
- **A cleared queue stays cleared.** The last song no longer returns after a reload, and clearing stops your other devices too.
- **A song whose file is gone says it isn't available,** instead of a server error.
- **Resetting an audiobook's progress** no longer brings it back on reload.
- **A server hiccup while a page loads** can't overwrite what another device was playing.

### Changed

- **The public library feed carries play counts.** Each song has `plays`, refreshed daily, and 0 while "share what I'm playing" is off. The feed is now `version` 2.

## [1.12.2] - 2026-11-03

### Fixed

- **A show's first episode plays in the iPhone app.** The server refused the app's stream ticket on the sample, so a show you hadn't followed yet could not be played. The website was not affected.
- **The stats page's numbers no longer overlap.** With both sidebars open, the plays, artists, albums and library counts ran into each other.

### Changed

- **The sidebars match the rest of the app.** They sit on the app's black with the page's bold headings, bigger artwork and one amber mark for where you are. The right panel leads with what's playing; activity moved to its foot, and it opens on activity when nothing is playing.

## [1.12.1] - 2026-11-02

A hotfix for 1.12.0. Nothing to do when upgrading: enrichment and your library carry on as they are.

The iPhone app is with Apple for testing. If you have an Apple developer account, you can build it and put it on your phone now: [kima-ios](https://github.com/Chevron7Locked/kima-ios).

### Fixed

- **Only the newest release's "what's new" window.** A new account, or someone who skipped versions, was shown every release's window one after another (1.10, then 1.11, then 1.12). Now the window shows only the newest release. What an older release still asks of you (1.11's "wipe and re-run" for libraries enriched before it, and its saved mood mix question) is counted on the version number as open and can be done from the changelog page, which now also has the mood mix choice.
- **A song whose file is gone is removed instead of holding enrichment up.** When audio analysis, sound vectors or fingerprinting find no file for a song, it is set aside at once and a library scan confirms it and removes it, with its album and artist when they are left empty (logged first, as scans do). It used to be retried for over an hour, holding the moods and similarity back. Nothing is removed when the whole music folder is missing (a drive that is not mounted), and a file that is there after all goes back into enrichment.
- **A restart no longer stalls audio analysis.** Songs the audio analyzer was working on when it restarted (a container restart, a crash, or turning the GPU switch on or off) went back to the server only after 15 minutes, and since sound vectors wait for every song's analysis, a restart near the end of a run held everything up for that long. They now go back in the queue within about a minute and are analysed once.
- **Enrichment runs in order on a fresh install.** Enrichment used to start on the songs a library scan had added so far, so on a new server audio analysis and sound vectors took turns batch by batch while the scan was still running, and the moods and similarity were rebuilt from part of the library every few seconds. Now enrichment waits until the scan has finished. Identification, artist metadata and audio analysis run side by side, then the sound vectors for every song, then the moods, then similarity. Audio analysis and sound vectors each finish every song they owe before the other starts, unless "Run audio analysis and sound vectors at the same time" is on; a song added in the meantime waits its turn. Mood tags, mood mixes and stations, and similarity now appear once the sound vectors are done for the whole library, not song by song.

## [1.12.0] - 2026-11-02

> [!CAUTION]
> ### Upgrading from 1.11 to 1.12 redoes your library's enrichment
> Kima now hears your songs through LAION-CLAP's music model (see Changed), so on first start 1.12 removes the sound vectors 1.11 made and builds them again in the background. Until it finishes, similar tracks, the vibe map, search by sound, and the mood stations and mixes fill in as songs are done; the What's New window, the vibe page and the radio page show how far along it is. 1.12 also analyses every song again in the background: the analysis now reads the middle 90 seconds of each song and maps valence and arousal differently (see Changed), so each song is analysed once more and then given its new sound vector. On a copy of a 9,176-song library with a GPU, the whole upgrade took 1 hour 55 minutes: about 50 minutes of analysis, 25 of sound vectors and moods, and 40 of similarity and the map. Without a GPU it takes longer; the music model alone takes about 1.8 seconds a song per processor thread. Everything else stays: music, playlists, plays, likes, edits, identification and artists.

**Upgrading from 1.10:** read 1.11.0 below first: its one-time wipe and re-run of enrichment is still needed. 1.12 then starts its own re-analysis and new sound vectors by itself, so they need no re-run by hand.

**Upgrading from Lidify:** go through 1.11 first. The all-in-one image no longer renames a database or user named `lidify` to `kima` at first start (1.11's image still does), so an install that goes straight from Lidify to 1.12 does not carry its old database over.

### Added

- **Delete your own account from the web app.** Settings → You → Account has Delete account for anyone signed in, member or admin, as the iOS app already did. It asks first, deletes the account and everything that is theirs (playlists, plays, likes, settings) and signs them out; the server's only administrator is refused, with the reason shown.
- **Re-file albums by their tags.** Settings → Library has a "Re-file albums by tags" button that is always there, also offered to admins in the 1.12 window and on the changelog page on servers set up before 1.12. It reads every song's tags again and moves each album to the artist its songs name, joining it to that artist's copy when there is one, and removes artists left with no albums. Names the old splitter cut at "and", "&" or "with" get their full name back, spelled as MusicBrainz spells it, once MusicBrainz confirms the id. Albums someone edited, and Discover's albums, stay where they are and nothing is merged into them; an album goes to Various Artists only when its songs name more than one artist; plays, likes and playlists stay with their songs. The result shows in the notification tray (`POST /api/library/refile`, admin only; it runs on the scan queue, one at a time).
- **Moods that come from listening.** Every song is scored on 22 moods (21 in use; "night" is each person's own late-night listening instead) by models learned from thousands of songs people have tagged with each mood (Deezer, MTG-Jamendo and others; all 22 beat chance on held-out songs), read from the same music-model sound vectors that match songs. A song counts as a mood when it scores 1.25 standard deviations above its own library's average, one line for mood tags, mixes, stations and the vibe map's mood view. Moods are a new enrichment step after sound vectors, with its own re-run; the analyzer no longer writes mood tags.
- **14 mood stations.** Calm, Energy, Intense, Happy, Melancholy, Focus: Calm, Focus: Energy, Feel-good, Late Night, Romantic, Road Trip, Nostalgic, Epic and Wildcard (`GET /api/library/radio/stations`). A station plays every song that fits, ordered so one artist doesn't run together. Late Night starts from the songs this person plays between 22:00 and 04:00 in their own time zone; Wildcard plays the songs no mood claims. The Summer, 3AM Thoughts and Friday Night stations are gone.
- **Daily mixes are recipes.** Each mix is a blend of moods and readings (`services/mixes/recipes.json`); a mix draws 20 songs that fit, evenly across the recipe, fresh each day and per person, so everyone's picks differ from 1.11's. No more than two songs come from one artist; if that leaves fewer than 8 songs, it allows three, then no limit. Recipes that lean familiar favour songs like the listener's 200 most-played of the last year, through the matching engine. Midnight Drive and Late Night come from the person's own night plays.
- **Podcasts, browsed like a podcast app.** Discovery comes from Apple Podcasts' own charts and categories instead of keyword searches (the old "top podcasts" was a search for the word "podcast"). The podcasts page leads with episodes in progress across every show and each followed show's newest unplayed episode, then "for you" rows from the categories of the shows you follow, the top shows, and a row of top shows for every other category (each opening its whole chart), loaded as you scroll. "More like this" ranks shows by how many of a show's categories they share. Search covers shows on Apple Podcasts and the episodes of shows you follow. A show you haven't followed shows its description, categories and newest 20 episodes with summaries, and plays its first episode (usually the one where the hosts explain the show), streamed from the feed and not stored. Deezer is no longer used for podcasts, and the old keyword recommender and its table are gone. Operators choose the chart country in Settings → Podcasts (default United States). New endpoints for clients: `GET /api/podcasts/categories`, `/charts?category=`, `/for-you`, `/listening`, `/preview/:itunesId/snippet`; podcast responses add `categories`.
- **Per-step enrichment reruns.** Settings → Library now has a step picker that re-runs from identification, artists, audio analysis, sound vectors, moods, or similarity — each clears itself and what genuinely depends on it (re-running artists keeps analysis and vectors; identification starts from scratch). Every step but moods also redoes similarity and the vibe map, since the formula reads artist genres, analysis and sound vectors and never the moods; a moods re-run leaves the map as it is. The full wipe-and-rerun is unchanged.
- **Update pings.** Every 24 hours Kima checks GitHub's releases API for newer versions. When one is found, an amber dot appears on the version number in the app; tapping it opens the release's What's New window. The check can be turned off in Settings → Storage.
- **A permanent changelog.** Every release's note and items stack newest first at `/changelog` and are never overwritten by the next version. Closing the release window marks it read, not done: anything a release still needs from you stays listed there and closes itself when the server sees it happen. The version number opens unread news, otherwise the changelog.
- **The library follows your disk.** A track whose file **two consecutive scans** cannot find is removed, with everything attached to it (plays, likes, playlist entries), and its title, artist and album are written to a removal log first. No timer: the next scan confirms. If 10 or more tracks and over 10% of the library vanish at once, nothing is removed — that is a dropped drive, not a deletion. Admins can read the log at `GET /api/library/removals`. A song replaced by another copy on the same album (an mp3 upgraded to flac, say) hands its plays, likes, playlist places and bookmarks to the copy before it goes. An empty music folder (a drive that isn't mounted) marks nothing missing. Songs already flagged missing before upgrading are removed by the first scan after it. To keep the old behaviour (flag missing files, never remove them), set `RECONCILE_MODE=flag`.
- **An ordered play queue for iOS.** `GET /api/library/artists/:id/play-tracks` returns only the fields a queue needs (id, title, track/disc number, duration, album cover, artist name) in canonical server order — effective year desc, title asc, disc/track within album. Only songs Kima can stream are included. The albums are the artist's library albums, not Discover albums; the endpoint returns them in its own canonical order, which the client consumes as-given, without the artist's full discography payload.
- **Untagged albums get their real MusicBrainz id.** An album whose files carry no MusicBrainz album id is now identified once from all its songs' AcoustID answers: the album more than half of its songs agree on, under its own title (edition words like "Deluxe" aside, but "Live" kept apart), becomes its id. It then gets Cover Art Archive covers, Lidarr ownership, Discover's "already owned" check and its year, label and genres, and its songs take their details from one album request. Library albums only; generic titles ("Greatest Hits") and albums the votes can't settle are left alone, and a file's own album tag always replaces an id chosen this way. On a 9,151-song test library, 331 of 489 untagged albums would be identified; with the tags of 426 tagged albums hidden, the vote named 373 of the 374 it decided exactly as their tags do.
- **Five more daily mixes.** Sleep, Summer, Epic, Dreamy and Nostalgic join the daily rotation, and every mood mix is 20 songs (it was 10).
- **A "Let people sign up" switch** in Settings → People turns open registration on or off; before, only the API could change it.
- **A link to phone pairing.** Settings → You → Apps links the `/device` page where the phone app is paired by QR code or code; the page's only link had been deleted.
- **Home stations and artist radio refill as they play,** without repeating a song, and carry on after the queue has ended; a home station starts over once it has played everything.
- **The player is a named "now playing" region**, so a screen reader can jump straight to it.

### Changed

- **Settings is five pages.** You (account, apps, playback, scrobbling) is the only page a member sees; an admin also has Library (enrichment status, its actions as one row each with a sentence saying what it does, corrupt tracks, performance, and the two start-over actions last), Sources (downloads, Lidarr, Soulseek, Audiobookshelf, podcasts), Server (address and storage, artwork) and People (users). Old links to a section of the single page go to the page that holds it.
- **One card size and tighter spacing.** Covers start from one size on every page, page titles are one size, and the small label line above each page title is gone.
- **Card grids fill the row.** Grids used exactly 180 px columns, so the width they couldn't divide was left empty on the right. Columns still start at 180 px and a wider screen still shows more of them, but each row's cards now share the leftover (198-210 px on laptops and 1080p, 200 px on ultrawide). Home shelves scroll and keep 180 px. Every page also ends with one room under its last row, owned by the layout: a section's breadth on a desktop, and on a phone, while the mini player floats over the page, the player's height.
- **Covers are sharp on high-density screens.** Every library cover was asked for at one size, about a card's width, so a 2x or 3x screen stretched it. A cover is now offered at several widths and the browser picks the one its screen needs (a 200 px card on a 2x screen gets 512 px). Blurred and faint backdrops keep their one small size.
- **Home shows each row as its own data arrives.** Home waited behind a full-page spinner for all seven of its requests, so the slowest held back the rest (on a throttled phone, 808 ms to first content; on slow 3G, 1.7 s). The page now draws at once with card-sized placeholders per row (348 ms and 480 ms in the same tests); a row that comes back empty or failed is hidden as before. On a TV remote, a row still loading is stepped over.
- **Artists have their own colour, so amber only marks what you can press.** The artist type colour was brand amber, the colour for controls, links, focus and the playing state. Artists are now a muted blue; amber is gone from empty-state panels, the device steps, user initials, the browse note, search's loading state and the import hint, and Discover's ready mark is the success colour. The mood mixer's party tile is no longer the tracks' violet.
- **Plainer words on search, stats and Discover.** Search's "discovery engine" header is a plain title and its P2P tab is named Soulseek; stats drops the label above its figures, and on a phone its sections fade at the strip's edge to show there are more. Discover's empty page loses its placeholder counts, and its explainer now matches what it does: seeds from recent plays, ListenBrainz then Deezer, a 30/40/20/10 split from close matches to wild cards, whole albums through Lidarr or Soulseek, a like keeps the whole album, six months between repeats by default. Tooltips are lowercase like the rest of the app, and the browser's own parts follow the dark interface: native controls and pickers, the caret, selected text and Firefox's scrollbars.
- **The container is healthy only when the whole stack is.** The all-in-one image's health check only loaded the web page, so a stack whose Redis would not start (backend down, every API call failing) showed healthy. It now also requires the backend's `/health` (Postgres and Redis) and the audio analyzer, and the sound-vector analyzer unless `DISABLE_CLAP` is `true` or `1`, and prints the reason when it fails. An analyzer counts as alive by its Postgres connection or a fresh Redis heartbeat, so a Postgres restart no longer reads as dead analyzers. The start period is 300 seconds. The split-container backend check uses the same backend verdict.
- **Station tiles show a cover from the station's own songs,** tinted in the station's colour, and every genre station has a colour of its own. The radio page asks for all its tiles' covers in one request, and each listener's cover for a station is picked once and kept until their local midnight, so after the first view the covers come from cache instead of changing on every visit.
- **The side panels slide instead of resizing the page as they move.** The page now lays itself out once when a panel opens or closes, not on every frame of the slide. The left sidebar's border moves with its panel, instead of jumping out ahead on open and staying behind on close.
- **The public vibe feed is rebuilt as soon as the library changes.** It was rebuilt only when someone asked for it, so the first request after a change got the copy from before it (on a feed nobody had read for days, a days-old one). With the feed on, Kima now checks every 30 seconds and rebuilds when anything in it changed.
- **Pages full of covers no longer run into the image limit.** The server allowed 500 picture requests a minute from one address; a page shows 50 to 80, so a person clicking quickly through a few pages saw blank covers for the rest of the minute. The limit is now 3,000 a minute.
- **Release radar in the sidebar.** The page of new and upcoming albums from the artists you follow is in the rail and the phone menu; nothing linked to it before.
- **Analysis drops seven unused mood readings.** The audio analyzer no longer computes MusiCNN's seven raw mood scores (happy, sad, relaxed, aggressive, party, acoustic, electronic) and the database no longer stores them: moods come from the learned mood step, and nothing read these. Analysis does a little less work per song.
- **Similar tracks always use the matching formula.** An install without the CLAP analyzer no longer falls back to a second, hand-weighted way of finding similar tracks; it shows none.
- **The CLAP analyzer is ONNX only.** The PyTorch code path it carried, which no image could run, is gone.
- **The queue lives in the right-hand panel.** The separate queue page is gone; the panel's up next list now moves, removes and clears songs as the page did, and an old link to the page opens home. The panel's open button works from the keyboard.
- **The right-hand panel is two tabs: listening and activity.** Each tab has the whole panel, so the lyrics get the full height. Listening, where the panel opens unless the bell or a download asks for activity, holds the playing song, then what is up next, its lyrics or its artist; activity holds everything Kima is doing, merged newest first with downloads running at the top, or just alerts, downloads, imports or history. The bell, and any page that asks for downloads, opens the panel on activity, and the tab carries the count of unread notices and running downloads. The tab not showing stays in place under the other, so up next and the lyrics keep their scroll position. The icon row with red badges, the numbered rows and the capitals are gone, the phone's activity overlay and the vibe page's sheet read the same way, and closed, the panel is a thin handle like the library's.
- **The sidebar's mixes show their covers.** Each mix tile draws its covers instead of a flat colour, each cover once and fitted to how many there are (one fills the tile, two sit side by side, three are one tall and two small, four fill a grid), and the mix and playlist page headers use the same tile; refreshing the mixes moved to the section header, so it is there even with no mixes, and a mix list that fails to load offers to try again. The rail's icons name themselves on hover and keyboard focus, and the sidebar's quieter text is easier to read.
- **Matching uses the music-tuned sound model Kima was meant to use.** Similar tracks, recommendations, Alchemy, Song Path, the vibe map, text search and the similar-artists re-rank now hear your songs through LAION-CLAP's music model, the one 1.10 ran, instead of the general-purpose CLAP model 1.11 switched to. Why: on every vibe test in the study it did better than the general model or the same, never worse. Songs placed next to each other share their rated mood more often, the feel read from the sound is closer to people's ratings, and the vibe map keeps more of each song's true neighbours. It still runs on ONNX Runtime without PyTorch, from five 10-second samples spread across each song. The feel layer was retrained for it on the same rated songs, and the vocal, acoustic and mood readings were refitted; the feel and genre weights are unchanged. **Upgrading:** the update removes the sound vectors the old model made and queues every song for a new one, the same work as Settings → Library Enrichment → re-run from sound vectors (use that to start it again by hand). Songs leave matching until they are done, and a fresh vibe map is laid out once they all are. The music model takes about 1.8 seconds a song on one processor thread, so about 30 minutes per 1,000 songs per sound-vector worker, roughly twice the general model's time. The image is about 165 MB larger: the music model's files are 782 MB against the general model's 619 MB.
- **Valence and arousal from audio analysis no longer pile up at the ends.** The analyzer stretched its mood models' answers and cut them off at the ends of the scale, so about one song in five read as exactly the calmest or the most intense there is. It now maps them with a fit to people's ratings of thousands of songs, which agrees with those ratings far better on music it was not fitted on, and leaves no song at an end. The mood mixes and mood stations no longer use fixed cut-offs on these readings: they are recipes over the learned moods (see Added), where a song counts at 1.25 standard deviations above its own library's average. Only three mixes still filter on a reading directly: Vocal Detox plays songs whose instrumentalness is 0.75 or more, Minor Key Mondays plays minor-key songs whose arousal is at or above the library's median, and Tempo Flow plays only songs whose tempo the analyzer is sure of (a confidence of at least 2, now stored for every song). **Upgrading:** every song is analysed again in the background after the update (the analyzer takes about 10 seconds a song on one processor core), then given its new sound vector.
- **Turning the GPU switches off keeps the GPU download.** It used to delete the roughly 3.4 GB runtime when both switches went off, so switching back on meant another 2 GB download. Now it stays on disk and does nothing until a switch is on again (a download still running when the last switch goes off is stopped). To free the space, stop Kima and delete the download by hand; the GPU guide (`docs/gpu.md`) says where it is for each install type.
- **Audio analysis and sound vectors take turns.** Sound vectors start once audio analysis has no songs left, instead of running beside it, so the two heavy models never share the processor and the GPU. New songs are analysed first, then given vectors. Songs added during a vector run wait for the songs CLAP is working on, then go first. An analyzer that has stopped holds nothing back. Admins who want both at once can turn on "Run audio analysis and sound vectors at the same time" in Settings, under Library Enrichment, or beside the wipe-and-re-run button in the release window; it warns about the load first. `GET`/`PUT /api/analysis/together`.
- **Songs are identified by their sound first.** A file whose tags don't say which recording it is now goes to AcoustID (audio fingerprints) before any MusicBrainz search, ten songs per request, and each reply is kept so no song is asked twice. Its ISRCs and genres then come from one MusicBrainz request per album (the album AcoustID lists under your album's title, or the album your tags name) instead of one request per song; songs AcoustID doesn't recognise, or matches only by length and not by title, still get the MusicBrainz name search first.
- **Your shows can be sorted by latest episode.** The podcasts page's "episodes" sort ordered shows by how many episodes they have; it is now "latest episode", the show that published most recently first. `GET /api/podcasts` gives each show's `latestEpisodeAt`.
- **"More like this" on a show you haven't followed** ranks shows by the categories they share, as it does for a followed show, instead of listing its first category's chart. New endpoint: `GET /api/podcasts/preview/:itunesId/similar`.
- **The release window says "What's new" everywhere.** In wide mode the back button used to read "{sender}'s note" (confusing — it navigates to the overview, not a note). Now it says "What's new" on every screen size.
- **Open item highlight is more visible.** The background went from 0.07 to 0.13 with a subtle inset ring, so it clearly differs from the item hover state.
- **Downloading is operator-only by default** (#238). Downloads cost money, use peer networks and fill the disk, so members can no longer start them unless the operator turns on Member Downloads in Settings → Download Preferences. Deleting stays operator-only either way, and the server enforces it at every download entry point; members keep browsing and searching. The weekly Discover run follows the same rule. The app shows download buttons only to people allowed to use them, and a member's playlist import keeps the songs already in the library and downloads nothing.
- **Audio analysis listens to the middle of each song.** It reads the middle 90 seconds instead of the last 90, so a fade-out, a silent tail or a hidden track after minutes of silence no longer stands in for the song (one track read as near silence because 84 of its last 90 seconds were silent). Tempo, key, energy, danceability and the analysis half of each song's valence and arousal come from this window; the sound vectors behind matching, moods and the vibe map sample the whole song. Songs analysed before 1.12 are analysed again by the update itself (see Upgrading), so every song's readings come from the middle 90 seconds.
- **Playlists can flip to reverse order.** A toggle next to shuffle reverses the list — the display order, the queue built from it, and it's remembered per playlist. Stored order and drag-to-reorder are untouched: dragging in the reversed view lands where it looks, not mirrored. (`?order=rev` works on the API too.)
- **Random Discovery plays ten artists.** It drew five random albums, so with the per-artist limit it fell to about nine songs, and when most albums were one artist's, that artist filled the mix (18 of 20 on one library). It now takes the first album by each of ten artists, in the day's order, and two songs from each. A library with fewer than ten artists has no Random Discovery.
- **At most two songs per artist in more mixes.** The mood mixes' limit (2, then 3, then none while fewer than 8 songs remain) now also holds for decade, genre, Random Discovery, More Like, Vocal Detox and Minor Key Mondays mixes; Your Top 20 and Rediscover have none. A decade or genre mix is offered only when its artists can fill 8 songs at that limit (on one library the 1980s mix had been 17 of 20 songs by one artist).
- **Minor Key Mondays and Tempo Flow changed.** Minor Key Mondays plays minor-key songs whose arousal is at or above the library's median, instead of energy of 0.45 or more. Tempo Flow uses only songs whose tempo the analyzer is sure of, since an unsure tempo put a song in the wrong band.
- **The container follows your time zone.** The all-in-one image forced UTC, so the `TZ` you set never applied. The daily mixes, Discover Weekly's Monday 05:00 run and the nightly clean-up now follow it; with `TZ` unset the container stays on UTC, and the Compose files default it to UTC.
- **One music folder for scans and downloads.** Scans read the folder set at startup while Soulseek, imports, retries and Lidarr read the saved one, so a folder changed in Settings took downloads somewhere scans never looked. Everything now uses the folder in use. A folder saved in Settings applies at once; it is refused if it does not exist, if `MUSIC_PATH` fixes the folder (the field says so and is locked), or if it does not hold most of the library's songs, since scans drop songs they keep not finding. The transcode cache size also applies when saved, with no restart.
- **Discover Weekly starts each week clean.** The weekly run cleared last week's suggestions but left Discover downloads no suggestion named, Discover albums nothing covers, failed Discover downloads and Lidarr's Discover-tagged artists to pile up. It now clears them all, as the manual clear does. An artist that another listener's current week or a running download still holds is left as it is, tag included. The manual clear no longer deletes every album-less artist in the library (the daily check does that). A listener's new Discover settings default to a playlist of 10 songs (it was 40).
- **Podcast covers come from the feed.** Shows and episodes give the feed's image, loaded through Kima's image proxy; the cover cache is gone. Covers had been served from files never refreshed since 1.11, and an install without those files answered every podcast cover with a server error. Links saved in a player before 1.12 redirect to the proxy.
- **A release-radar download never joins Discover's.** The radar kept its own check for "already downloading", which counted Discover jobs, so tapping an album Discover was fetching joined the Discover job; and two taps at once made the second fail. It now uses the same check as every other download, and two taps make one job.

### Removed

- **Unused server endpoints.** Nine API routes that neither the web app nor the iOS app calls: enrich-now for one artist or album (and the per-user enrichment service behind it), a podcast episode's cache status, recent releases, the Spotify import session log, the Spotify credentials test, the vibe status counter, similar tracks under recommendations, and the admin mood-bucket backfill.
- **More routes nothing calls.** `GET /api/plays` (recording a play is unchanged), `POST /api/spotify/parse`, `GET /api/releases/upcoming`, the seed-based `GET /api/recommendations` and `/api/recommendations/albums`, the non-streaming form of the artist preview, `GET /api/downloads` (the list of download jobs; the web app and the iOS app read active downloads from the notifications), `GET` and `PATCH /api/downloads/:id`, `/api/discover/generate/status`, the `/api/discover/exclusions` routes, `GET /api/library/cover-art-colors`, `GET /api/analysis/track/:id`, `GET /api/browse/playlists/featured` (both apps read the same charts from `/api/browse/all`; a playlist id that is not a number now answers 404), `POST /api/playlists/:id/pending/reconcile` (every library scan already adds waiting songs that have arrived, for every playlist) and `POST /api/onboarding/enrichment`.
- **Offline downloads.** The `/api/offline` routes and the "user cache size" slider in Settings are gone: neither the web app nor the iOS app used the routes, and the slider only set a limit for them. The server panel's cache size now counts the transcode cache alone.
- **The "Auto enrich metadata" switch.** It changed only which settings rows showed; those rows now always show. The stored Spotify client id and secret are gone too: playlist import reads public playlists and needs neither. The download-path setting is gone: it was saved but never read, because Lidarr and Soulseek download into the music folder.
- **NZBGet in the server and services compose files.** `docker-compose.server.yml` and `docker-compose.services.yml` now run SABnzbd (web page on port 8085, settings in a `sabnzbd_config` volume), as `docker-compose.yml` already did. Someone who keeps an old copy of either file keeps their NZBGet container and its settings.
- **The Lidify database rename, and `SESSION_SECRET` in the all-in-one compose files.** See Upgrading for the first. The image keeps its own session secret in `/data/secrets`, so `docker-compose.prod.yml` and `docker-compose.server.yml` no longer pass one (the split `docker-compose.yml` still does).
- **The custom mood mix generator**, which nothing called since mood mixes became recipes.
- **`MAX_ANALYZE_SECONDS`.** Analysis always reads the middle 90 seconds of each song, so the setting is gone from `.env.example` and the image; a value you set is ignored.
- **The `PODCAST_DEBUG` switch.** It only added detail lines to the podcast stream's debug log, which showed only when debug logging was already on; it is gone from `docker-compose.yml` too.
- **The bulk remove-songs endpoint `DELETE /api/playlists/:id/items`**, which nothing called (removing songs from a playlist works as before), and `enrichmentSettings` in `GET /api/auth/me`'s answer.

### Fixed

- **An album is filed under one artist, chosen from all of its songs.** Each song used to pick its own artist, so one song tagged with a guest (a single track of HIStory under Janet Jackson) split off its album under that guest. The scanner now reads every song in the album's folder and files the album under the artist most of them name; a compilation goes to Various Artists. A tag listing two artists separated by an invisible character is read as two names, not glued into one made-up artist, and a joint credit with a MusicBrainz id for each artist files under the first. A joint credit with no ids ("Michael Jackson & The Jackson 5") files under its leading artist when that artist is already in the library and MusicBrainz has no artist by the whole name (with several names, the longest leading part the library has: "A & B and C" can go under "A & B"); Simon & Garfunkel, Bob Marley & The Wailers and the like stay whole, and when MusicBrainz cannot be sure, nothing moves. An artist whose details could not be found is looked up again when it gains new songs. Albums already filed wrongly are fixed by the new re-file (see Added).
- **No stray 0 in artist and album headers.** An artist with no listener count, an album with no songs counted, or a year of 0 showed a lone "0" before the album count.
- **Behind a reverse proxy, a save no longer fails now and then with a 502.** Kima's web server closed an idle connection after about 6 seconds, while proxies such as nginx keep theirs to Kima open for 60. A proxy could send a request down a connection Kima was just closing; a page or song loaded again on its own, but a save (a like, a playlist change) came back as an error, since a proxy may not resend one. Idle connections now stay open 65 seconds, so the proxy always closes first.
- **The phone layout no longer slides under the top bar when the browser's toolbar moves.** On iPhone Safari with the address bar at the bottom, the page behind the fixed bars sat about 40 px off: the vibe map's top buttons hid under the top bar, a black strip opened above the tab bar, and the pulled-up sheet's handle went under the bar. The phone shell is now fixed to the screen, in the same coordinates as the bars.
- **Favorites, discovery and Deep Cuts count only your own plays.** They counted everyone's plays together: favorites was the server's most-played songs, and a song anyone had played was no longer a discovery or a deep cut for anybody. Favorites now weights by your listens, discovery and Deep Cuts take songs you never played, and each falls back as before when you have no plays.
- **Discover never deletes an album its own records don't show it fetched.** The weekly clear could delete your own music: an album you added under an artist carrying Discover's Lidarr tag, or your own copy of an album Discover had downloaded and cleared while that download's record still said Discover. Discover now deletes an album only when its own records (a suggestion, or a Discover download) name it and no listener has made it theirs (marked as theirs, liked, or their own download request). An album filed as Discover that no Discover record names goes back to the library as yours, with nothing deleted. Clearing an album clears its download records, so a later copy of your own is yours. A Lidarr artist with no files is only forgotten by Lidarr, its folder left, and kept while a listener's own request for it is open.
- **The scanner and the re-file file albums by one rule.** The scanner now keeps an album under its lead artist the way the re-file does, so a re-filed album does not split again on the next scan when its songs sit in one folder. When a row holds the files' MusicBrainz id, only that row counts as the right artist, so albums split between it and an id-less namesake are joined. An album goes to Various Artists only when its songs name more than one artist (a featured credit is the same artist). A share link to an album the re-file merges away points at the album it joined. Unknown Artist and Various Artists are no longer asked of MusicBrainz again.
- **AcoustID stays first, and fingerprints it refuses stop holding albums.** While AcoustID is paused, a song answers from its saved replies only when they settle it and otherwise waits, with no retry spent; no lower source names it in AcoustID's place. AcoustID silently drops a fingerprint it refuses from a batch, so such a song (and one whose length rounds to nothing) is now saved as refused for a day, and its album and the batch no longer wait on it. A song votes for the albums of every recording whose title matches, not only the closest one's. The file's own fingerprint tag is asked first and the computed one when the tag finds nothing. An album takes the release group MusicBrainz answers with, so a merged id is not stored, and re-running identification forgets the album decisions.
- **Mixes offer only songs that can play, night mixes keep their artist cap, and mixes refresh once the moods settle.** Songs a scan found unreadable are left out of matching's candidates (similar songs, song path, radio, familiar mixes, night mixes) and every mix. A saved mood mix holds only playable library songs, and its Home card counts only those; a save with none is refused and keeps the previous mix. Night mixes hold at most 2 songs per artist across your own songs and the top-up, without a song twice. During a first analysis the mood step no longer throws away the cached mixes every cycle: they are dropped once, when analysis and sound vectors settle.
- **The settings menu marks the section you picked.** A section too near the bottom to scroll to the top used to be marked as the one above it. A picked section now stays marked until you move the page, and the last section is marked when scrolled to the bottom.
- **Opening a page no longer writes the playback state straight back.** Restoring what was playing from the server counted as a change, so a second after every page load the same state was saved again, and when the song arrived after that second the save went out without it. The page now saves only a state that differs from what the server holds, and only after the restore has finished.
- **Leaving the vibe map frees what it drew with.** Each visit kept a whole renderer alive; the map now releases it when it closes.
- **Covers are never half-written.** A cover asked for wider than it is is served as it is, with no duplicate copy under a sized name, and a resized copy is written under a temporary name and renamed, so a request arriving mid-write, or after a crash, never gets (and caches for a year) a partial file.
- **An online artist's top songs list a repeated title once.** Deezer can rank one song twice under one title; the higher-ranked one is kept, as the library artist page already did.
- **Discover songs stay in Discover.** Discover Weekly's suggestions are yours to try, not your library, but they leaked almost everywhere. They no longer play on any radio station or mood station, appear in any mix, mood page, search result, artist page, similar-track list, song path, blend or sound search, show as stars on the vibe map, or count toward recommendations and "more like this". The collection's Refine panel now means what it says: "in your library" shows library albums only (it also listed Discover albums an old ownership record still pointed at), "recommended" shows your own current Discover albums (it showed every listener's), and "all" shows both. Discover songs are no longer identified, analysed, given sound vectors or mood scores, and no longer count in your library's averages or on the enrichment page. Liking a song moves its whole album into your library and starts its enrichment straight away; unliking moves it back to Discover. Genre stations play your library only.
- **Your own albums are no longer filed as Discover.** Kima filed an album as Discover when its title matched any Discover download, by any artist, or when Discover had ever suggested its artist; a daily check did the same to albums already in your library; and later scans marked Discover albums as yours. So albums you got yourself (often more by an artist Discover introduced you to) sat in Discover, and Discover albums showed up in your library. Now one rule decides, everywhere: an album is Discover only when a Discover download asked for exactly that album (the same release, or exactly the same artist and title). A suggestion alone says nothing, and an album you liked or asked for yourself is never Discover. On upgrade, Kima sorts the albums once, from Discover's own records only. An album filed as Discover stays there if a Discover download asked for it; every other one moves to your library as yours, and nothing is deleted. Albums in your library that a Discover download asked for go back to Discover, unless you made them yours: a song of the album is liked or in a playlist, the album was edited, a like brought it in, its songs have 3 or more plays across 3 or more different songs, you own another album by that artist, or the library holds a second copy of the album. Lidarr's Discover tag marks an artist, not an album, and counts as no evidence anywhere.
- **Genre stations no longer split one genre by its spelling** (#235). "Hip Hop", "hip-hop", "HipHop" and the like (any case, spaces, hyphens and dashes, underscores, slashes, dots, apostrophes, an accent typed as its own mark) are one station, named by the spelling most of its songs carry, and it plays every spelling. A genre station named only with punctuation plays nothing instead of the whole library, and a `%` in a genre name is a letter, not a wildcard. The genre list is also faster: about 0.7 s instead of 1.0 s on 200,000 songs, and 0.8 s instead of 2.1 s right after a large scan.
- **An external slskd's download folder can be set in Settings** (#215). Kima looked for slskd's finished downloads only in `/soulseek-downloads` (or `SLSKD_DOWNLOADS`), so when slskd's folder was mounted elsewhere it never found a finished file and asked other peers for the same song again. Settings → Sources → Soulseek, in slskd mode, now has the folder as Kima's container sees it; empty keeps the default. Testing the connection and retrying pending songs already worked without Kima's own Soulseek login in 1.11.
- **Shuffle All draws from the whole library** (#186). It took the first 300 songs in the order the database keeps them, so it kept playing the same slice of a large library; it now draws 300 at random from every song that can play.
- **The collection's refine controls fit the screen** (#216). The Refine panel ran past the bottom of the page at laptop, tablet and phone sizes, so sort and page size sat under the player bar until you scrolled. Wider than a phone there is no panel now: show, sort and page size sit on the toolbar line, with Reset beside them once something differs from the default. On a phone the Refine button opens them as a sheet from the bottom: sort first, the filter as a three-way switch, each setting a radio group (arrow keys, Home and End), and the button tells screen readers what is changed. On a TV the controls and Shuffle are a row of their own, between the tabs and the albums, with sort and page size as switches rather than dropdowns; before, the remote could reach neither.
- **The collection's mood band says what it shows.** The thin band under the collection's title is split by each mood's share of your library. The songs that stand out on no single mood were a plain grey stretch; they are now a blend of the five mood colours. Hovering the band, or tapping it on a phone, says what makes a song a mood: scoring 1.25 standard deviations or more above your library's average for it. The band and each album's and artist's mood dot now come from a small summary instead of the whole vibe map, which was 5.7 MB on a 9,400-song library.
- **The Fire TV remote's Back button works.** Fire TV sends Back as its own key, which Kima ignored; on the TV layout it now does what Escape does: closes what's open, then returns to the tab row.
- **Podcast search counts against Apple's limit like Kima's other Apple requests.** It called Apple directly, outside the queue that keeps Kima within Apple's limit; it now goes through it, ahead of background work, and still gives up after 5 seconds, waiting included.
- **A podcast download cut off by the host no longer leaves a half file in the cache.** Kima deleted the partial file while it was still being closed, so it could reappear; it now waits for the file to close first.
- **On a TV remote, a row that loads in above you no longer moves you onto another row.** The remote reads where the focus really is, remembers each row's column by the row itself, and starts a row at its first card from its "show all" link.
- **A setting saved in the old encrypted format can no longer come back as garbage.** Values stored before 1.10's encryption change had no tamper check, so read with the wrong key they came back as random bytes about one time in 256 instead of being refused; and a value saved under the oldest key form was missed when the current key happened to pass. Kima now accepts only text, tries both key forms, and otherwise asks for the setting to be re-entered.
- **Songs of one album no longer fail when they save the same new genre at the same moment.** Two songs finishing together both tried to create the genre, and one failed with a duplicate-name error until its retry.
- **Two songs of one album asked about at once share one MusicBrainz tracklist request** instead of each making its own.
- **Playing music no longer leaves a "not found" error in the browser's console** once per session. The player sent a report the server had no use for on most installs; the server now tells the player up front whether to send it.
- **Song previews play again.** Every 30-second preview (in search, browse playlists, and album and artist pages for songs you don't own) answered "not found": Deezer stopped honouring the search Kima used to find them. Previews are now found with a plain search, matched by artist and title with or without the credits Deezer adds ("feat. …", "Radio Edit"), and a well-known song buried under covers in that search is found among its artist's own popular songs.
- **Artist photos and related artists come from the right artist.** Two Deezer lookups took the first artist with the name you asked for, which can be an obscure namesake ranked above the real one; they now take the most-followed artist of that name, as the artist page's popular songs already did.
- **Members can no longer start downloads through a playlist import while downloads are operator-only** (#238). Importing a playlist without choosing albums still searched Soulseek for every song not in the library and downloaded it; it now does that only for someone allowed to download, and an import queued before an admin switched member downloads off no longer downloads either. Songs a member's import can't match stay on the playlist's pending list for an operator to retry.
- **Playlists stay current on all your open devices.** Your other open devices used to see only a reorder as it happened (and a finished import adding its playlist to their list). Now every change reaches them as it happens: creating, renaming, making public or reversing a playlist; adding, removing or reordering its songs, or removing a song still being looked for; hiding or deleting it; saving a mix or a What's-new mood mix; a Subsonic app's changes; playlist imports (Spotify, Deezer, M3U) and the songs they find later; and songs leaving the library (deleting a song, album or artist, clearing Discover, or a scan removing songs whose files are gone). A device showing a playlist deleted elsewhere closes it, including when it only learns of the delete because the playlist answers "not found". When the live connection drops and comes back, the app refreshes what that connection keeps current (playlists, notifications, downloads, albums, enrichment progress, recently added and your imports); before, it refreshed only notifications and downloads. Someone else viewing your public playlist doesn't see your changes live; they show up when that person's page loads it again.
- **Quick edits to a playlist no longer undo each other on screen.** Each answered edit fetched the playlist while later ones were still on their way, so those briefly vanished; and when several edits in a row failed with no connection, the playlist could be left showing one of them as done. Now the playlist is fetched once the last edit is answered, and put back as it was only if none of them went through.
- **Saving a mix as a playlist works when some of its songs have left the library.** The save failed and left an empty playlist behind, which then blocked a retry as "already saved". Songs no longer in the library are left out; if none are left, the save says so and makes no playlist.
- **A Subsonic app's playlist change naming a song that doesn't exist changes nothing.** A rename sent with it was applied before the song failed, and creating a playlist with such a song left an empty playlist. The whole request is now refused with "not found".
- **TV mode's Back works on every page, and only when nothing else on the page uses it.** Back (the Escape key) returned to the tab row only on pages built of TV rows, and only with a card focused; on an artist or album page, or once the focus was lost, it did nothing. It now returns to the tab row from anywhere in the page. And Back that closed something (the sleep timer, a playlist rename, the What's new window, the sidebar's menu or new-playlist box, the library filter panel, podcast search results, an open hour on the listening clock, the stats page's shortcut list) or left the TV search box also jumped to the tab row; now it only does the one thing.
- **A song whose fingerprint was retried asks AcoustID once it has one.** A song whose audio fingerprint failed could only be identified by name, and when retrying it from the failures screen then gave it a fingerprint, its identification stayed closed as "no match" without ever asking AcoustID. It now asks as soon as the fingerprint is stored. A retagged file is also read again before its songs are asked about in a batch, and a batch answer that has expired is asked again.
- **Checking a show for new episodes says what went wrong.** A feed that is gone answers "not found" and one that doesn't answer (or answers with a web page) "try again shortly", instead of a server error.
- **A show's categories are read from its feed correctly.** Categories written with single quotes were missed, and a category tag inside an episode was taken as the show's.
- **Saving podcast progress without a length keeps the length already saved,** instead of setting it to zero.
- **Category rows on the iOS podcasts screen ask Apple only for real categories,** each once, so an unknown or repeated id no longer costs a request to Apple.
- **The podcast search box no longer claims to be a keyboard-navigable list.** It told screen readers to expect arrow-key movement it never had; its results are now plain buttons, reached with Tab.
- **A What's new choice that fails to save says so** in the notification tray, instead of quietly switching back.
- **The changelog page shows what you just did.** Answering or running something from the release window now updates `/changelog` straight away, and the page reads the server again on every visit, so an item that finished meanwhile (a re-run of the library) shows as done.
- **Subsonic apps that search with `search2` get results again.** Kima answered `search2` under the old `search` label, so apps that read `searchResult2` found nothing.
- **A list page asked for a negative or garbled starting point answers normally** instead of with a server error: albums, artists, songs, the removal log, enrichment failures and Subsonic album lists. A Subsonic album list asked for a negative size no longer counts back from the end.
- **Covers whose host can't be reached say "try again shortly"** instead of a server error, including a connection that drops twice in a row, and a host name that doesn't exist is no longer reported as a refused address. A host that answers with its own error or "too busy" (Cover Art Archive does, now and then) is treated the same way: the cover is tried again next time instead of being taken, and remembered for an hour, as having no picture.
- **A long queue no longer slows every page.** The queue list in the side panel and the vibe page's sheet drew every song in the queue, so a queue of a few thousand songs put hundreds of thousands of elements on every page while the panel was open. It now draws only the songs in view.
- **A cover whose stored file is gone shows on the first load.** When an album's cover file had been removed (the cover cache cleared, say), Kima found the cover again and sent the browser off to the picture's own host, which the web app's security rules forbid its background helper to follow, so the cover stayed blank until the next visit. Kima now fetches the found cover itself and serves it, as it does for every other picture.
- **An idle audio analyzer no longer logs an error every few seconds.** Waiting for work on an empty queue ended in a "Timeout reading from socket" error and a reconnect, over and over, because the Redis library the image now ships gives up on a reply after 5 seconds, exactly as long as the analyzer waits for a job.
- **A new queue limit applies as soon as it is saved,** instead of up to a minute later.
- **A link to an artist that exists nowhere says "Artist not found".** It showed an empty artist page named after the link. A name MusicBrainz does not know still gets its page when Deezer has its songs, a picture or similar artists.
- **When Deezer's request limit is reached, Kima waits and asks again.** Deezer answers a quota hit as an ordinary reply, so it was taken as a success and the lookup simply failed; and a failed request no longer leaves Browse's featured playlists empty for a day. Several lookups of the same artist's popular songs at once now share one request. And any outside service (MusicBrainz, Deezer, Apple and the rest) that answers again after a burst of "too many requests" is used again at once, instead of every request waiting out the rest of a minute.
- **Seeking reaches the end of a song whose file is longer than its tagged length,** as the progress bar already showed.
- **The player's song title is no longer a page heading.** The full-screen player added a second top-level heading over the page behind it, and the three players marked the title three different ways.
- **The last podcast or audiobook position is saved when you close or leave the page.** The save sent as the page closed was cancelled by the browser; it is now sent so the browser finishes it.
- **A podcast episode or audiobook you listen to the end stays finished.** At the end of a file the browser reports a pause just before the end, and the player saved that pause as "not finished" alongside the "finished" save; whichever arrived last won, so finished episodes sat in "continue listening" at 100% or more. Pausing, closing the page or switching away after the end no longer saves over it either.
- **The next episode plays when one ends, and the player's next button works for podcasts.** "Next" was the next row of the show's page (newest first, so the older episode), and only when playback started there; resuming from "continue listening" just stopped. It is now the show's next episode by release date that you haven't finished, wherever playback started. New endpoint: `GET /api/podcasts/:podcastId/episodes/:episodeId/next`.
- **An episode listened past 95% counts as finished.** It leaves "continue listening" and "next" skips it; replaying it from early on makes it unfinished again. The 95% is measured against the audio's own length as the player reads it, never the feed's listed length (which runs minutes short of audio with ads stitched in). Episodes saved past their listed end before this are marked finished once, when the server upgrades.
- **Unfollowing a show forgets that one of its episodes was playing,** so the player no longer comes back to an episode of a show you've left.
- **Leaving a page in the middle of a save no longer reports an error.** An answer cut off as the page closed was logged as "failed to save podcast progress" even though the server had already saved it.
- **The enrichment bars reach 100% when every song that's there is done.** Songs whose files are gone (an album replaced by a better copy, say) held every bar short of 100; they're now left out and shown as "files missing" beside the count. The bar called "Mood Tags" is "Song Identification": it always counted which recording each song is (AcoustID and MusicBrainz), not moods, which come from audio analysis.
- **A show whose feed couldn't be read once stops being listed as failing** the next time its feed is read. A moment without network kept every show it touched on the enrichment failures list for good, and the message said the feed couldn't be parsed when it couldn't be reached.
- **Changing an album's MusicBrainz id no longer drops its ownership protection.** The album editor's id change relabelled the album's "owned" record as coming from enrichment, which could let the nightly integrity check move a library album into Discover; it also created ownership where there was none and left Discover exclusions and compilation ownership behind. Every record keyed on the old id now moves with it, keeping its source.
- **Podcast episode lengths.** Ad networks stitch ads into episodes when they're downloaded, so the length a feed lists runs short (Dungeons and Daddies episodes measured 7–10% longer than listed). Kima now measures each cached episode's real length and stores it, and the first play, before the episode is cached, gets the real size from the host instead of the size the feed declares (which the browser turned into a length off by over half an hour). The player's clock no longer freezes at the listed length, and seeking reaches the real end. A malformed progress save answers 400 (or 404 for an unknown episode) instead of 500.
- **Podcast downloads judged by what the host sends.** A download from a host that states no file size was measured against the size the feed declares, which can belong to another file, so complete episodes were thrown away three times and never cached. And a connection dropped in the first moments of a download left the episode marked as downloading until the server restarted. Downloads are now judged only by the host's own size, and a stored episode's size is the size of the file Kima holds.
- **Touch-screen hover-reveal controls** (#228) on artist and album pages now respond to taps. Before, the controls that appear on hover were stuck off on touch screens (8 places fixed: play/edit/queue/lyrics on album and artist pages). A song preview playing shows like a song playing: its row pulses and its number stops it. The number turns into a play icon only on screens that can hover, so a tap no longer leaves it stuck.
- **Preview stream range requests** (#227) (the artist and playlist preview-stream endpoints) now forward `Range` headers through the shared preview proxy (`proxyPreviewStream`), and are tested against a local upstream server that answers with a real 206.
- **Subsonic `search3` with an empty query** (#223) enumerates the library (same as `getAlbumList2`) instead of returning an empty response.
- **Lidarr's webhook check reports Kima's version.** It answered "unknown" in the published image, which starts the server with `node` rather than `npm` and so never set the variable it read.
- **Delete lives on the artist and album pages, for admins** (#238). Touch screens showed a delete button on every card of the collection grid, beside the tap that opens it. Deleting an artist or album is now on its own page, shown only to an admin and only for library items (an artist with an owned album, an album filed in the library). The confirmation stays open and says so in the notification tray if the delete fails; afterwards the lists that could show it refresh and the page returns to the collection. Song rows keep their own delete.
- **The analyzer refuses impossible loudness readings.** A measurement outside −70…0.5 LUFS, or a range past 60 LU, is a meter or decoder failure, not music — one once reached the database as +2868 LUFS. It is now stored as no measurement, with a warning naming the file. Quiet real audio passes untouched.
- **`prisma migrate dev` works again.** The 1.11 play-heard migration read Prisma's own migration table without checking it exists, so replaying the history onto a fresh database (`migrate dev`'s shadow database, or a raw SQL replay) failed there. `migrate deploy` was unaffected. The full history now applies clean to an empty database.
- **A song whose file is back is no longer missing.** A track flagged missing by one scan kept the flag after its file was found again (a file moved to another disk and linked back, for example), and could then be removed. The flag now clears whenever a scan finds the file.
- **Following a show twice, or one whose feed moved, works.** Following looked for a stored show by feed address only, so a show Apple had moved to a new feed address, a double click, or two people following the same new show at once failed with a server error. It now finds the show by its feed or its Apple id and adds the follow once.
- **Podcast failures say what happened.** An unknown category, a show Apple doesn't know, or a host refusing an episode answers "not found"; an Apple outage answers "try again"; and a bad reply from Apple is no longer remembered as "no shows" for hours. Following a feed says whether nothing is there, the host is not answering, or what it sent is not a feed.
- **Leaving or reopening a page no longer reports errors.** Requests the browser cancels when you leave a page were logged as failures, and a page brought back from the background on a phone could stop reporting real errors at all.
- **The page after onboarding** no longer starts a second Audiobookshelf sync (or logs errors when Audiobookshelf is off).
- **Moving a song in a playlist shows at once**, reversed or not, instead of after the page refreshes.
- **Episode artwork shows on every show page.** Episodes with their own art were drawn straight from the feed's host, which the app's security policy blocks for most hosts, so their art was missing (and errors were logged). It now loads through Kima, like every other image.
- **Escape in a confirmation closes only the confirmation**, not the window behind it, and focus goes back to the button that opened it.
- **A show you just followed appears in search right away**, and one you removed disappears.
- **Names in any script match.** Titles and names written without English letters (Japanese, Hindi, Thai, Cyrillic and so on) were treated as blank in several places, so different songs matched each other: Spotify import took any such song for any other (asked for 道 it matched 花束を君に as exact), Soulseek's album download paired such tracks with whatever file came first, and Discover merged different Hindi and Thai names. Every comparison now keeps the letters of every script; a title with no letters or digits at all matches only itself. Search by name and genre works the same way, and Subsonic apps' genre filters match the web app's.
- **Artist and album keys for names in other scripts are repaired.** The July 2026 upgrade computed them wrongly on a database that sees no letters outside English: a name in another script was keyed by its own id, and the scanner then filed a second copy whenever a file arrived without a release-group id. Once per install, before the workers start, Kima recomputes every key and sort name the scanner's way. Where two rows want one key the older keeps it and the other is logged, not merged.
- **Deleting an artist deletes only its own files.** It removed the top folder of each of its songs' paths and any folder named after it, which took other artists' files with it when music was filed by genre, in a shared compilations folder, or under an artist whose name matched another folder. It now deletes the artist's song files, then each folder that held them only when what is left is leftovers (pictures, `.nfo`, `.cue`, `.lrc`, `.log`, system files); any other file, a link or an unreadable entry keeps the folder, and nothing outside the music folder is touched.
- **Subsonic apps list only songs that can play.** Album pages, album lists, starred songs and album search counted or left out songs whose file is missing or unreadable inconsistently; an album's song count, length and song list now hold only playable songs, and an album with none is not listed.
- **An edited song title shows everywhere.** The player bar, the full-screen and overlay players, the lock screen, the queue, the now-playing panel and every Subsonic reply showed the file's title after the title was edited in Kima; they now show the edit.
- **C# and the other sharp spellings count as their flats** in key similarity and in the Key Journey mix.
- **A liked Discover album untags every artist of that name, and a liked artist's downloads are kept whatever the spelling.** Finding the Lidarr artist by lowercased name took the first match and left a namesake tagged, and the weekly clear kept a liked artist's downloads only when the names matched lowercased. An unavailable suggestion now leaves the list only for the same release or the same artist and title, not for any album whose artist and title merely contain them ("Alive" stood for "Live"). A running Discover download shields only the album it names.
- **One album spelled two ways notifies once.** Duplicate download notices were caught only when artist and album matched lowercased; accents and apostrophes now fold.
- **The Discover page no longer shows a stale "0 of 0" progress, and shows the day the server's week starts on** whatever the browser's time zone; a browser west of the server showed the Sunday before.
- **A re-run no longer dies on a database deadlock.** A re-run, a similarity build, a map write and the analyzers locked the same rows in different orders, so Postgres could kill a re-run after its queues were emptied, or leave the old map standing. They now lock in one order.
- **An unsupported audio file names its codec** in the failure list in Settings (`UNSUPPORTED::dts`), instead of `unknown`.
- **The artist play queue skips rows it cannot stream.** `play-tracks` now serves only library-owned albums with uncorrupt files still on disk — the same rule the search doors use — so a failed or still-pending download can no longer ride into an iOS queue as a 404. (Live example on the test stack: the endpoint served 413 rows where 410 were playable.)
- **Similar artists you own are found whatever their spelling.** The artist page looked each one up by its plain lowercase name, so "Sigur Rós" or "Hall & Oates" showed as not in your library, with no picture.
- **Popular songs join the ones you own whatever their apostrophes.** An artist page showed Deezer's "Evil's Twin" as a preview beside your own "Evil’s Twin".
- **Recently added fills its row.** It read only the 20 newest albums, so one artist adding many left the row short.
- **Recently added and recently listened leave out Various Artists and Unknown Artist.** They name no one, so a new compilation or an untagged album put a placeholder card at the front of the row; the rows now fill with real artists.
- **Subsonic apps get one consistent answer for what a song streams as.** Apps were sometimes told a song would play one way and then got another: a 128 kbps cap could give a 192 kbps MP3, and `stream.view` ignored `format=mp3`. A song now plays as it is when it fits the app's format and cap, else as the highest MP3 within the cap; a cap is never exceeded, and a cap of 320 means a 320 kbps MP3 of a lossless file rather than the file itself.
- **A song an import finds by its title alone keeps its place in the playlist.** It landed out of order, or took a waiting song's place and failed the whole import.
- **A failed playlist import shows one row in the tray,** not one from the import and one from the worker.
- **Retrying a failed podcast checks its feed again.** The retry button took the failure for a song's, found no such song and cleared it without the feed ever being tried. It now makes the feed due for the next refresh, and the failure clears when that refresh works.
- **Editing a deleted artist, album or song answers "not found"** instead of a server error.
- **The metadata editor opens above the page.** Opened from an artist or album page, its Reset, Cancel and Save buttons were clipped under the song list. Resetting metadata and clearing Discover now ask in Kima's own dialog, not the browser's pop-up.
- **A picture's address is used as sent.** Cover, shared-cover and audiobook-series addresses were decoded twice, so `%25` named another file and a series called "100% Hits" answered with a server error.
- **A failed first scan no longer says "Ready to Go!"**; it says once that the sync did not finish.
- **The right-hand panel pushes the page as it opens and closes,** instead of the page snapping over in one step.
- **The enrichment speed slider no longer shows a made-up rate.** Its "~N artists/min" was six to ten times the slider value and measured nothing.
- **A song waiting on a rate limit names the source that limited it,** and waits on that source's pause, not another's.
- **A new GPU download is checked with its own CUDA libraries.** The check after installing used the running install's, so a first install was checked with none and a refresh against the old ones.
- **Changing the analyzer's worker count and changing it back no longer leaves the first change waiting,** and the analyzer reconnects to its database after five errors in a row, not after one error following a quiet spell.
- **Saving settings no longer writes a `.env` file.** It rewrote `../.env` with Lidarr, Audiobookshelf, Soulseek and cache values, which nothing in the image read, and set `LIDARR_ENABLED=false` on any save without Lidarr fields; in a checkout run from source it edited the project's own `.env`.
- **Turning Lidarr or Audiobookshelf off during first-run setup is saved** even when no settings are stored yet; before, Lidarr stayed on.

### Security

- **Redirects are checked at every hop.** Kima checked only the first address of a feed, episode, cover or link it fetched; a redirect could then send it to an address inside your network (a cloud metadata service, say), which any signed-in member could read back through Kima. Every redirect is now checked, internal addresses are recognised however they are written (IPv6 forms of IPv4 addresses included), and a name that resolves to an internal address is refused when Kima connects.
- **Signing out clears what the app remembered.** The next person to sign in on the same tab could see the last person's cached answers (playlists, shows, search results) for a few minutes. The app now forgets them on sign-out.
- **A show's Apple id can't be claimed by another feed.** Following stored whatever Apple id came with the request, so a member could tie a real show's id to their own feed, and others following that show by its id got the impostor. An id is now kept only when Apple confirms it belongs to that feed.
- **Audiobookshelf is asked only for covers and books.** The cover route passed any address it was given to Audiobookshelf with Kima's API key and returned the answer, so any signed-in listener could read other Audiobookshelf API pages through it; a book id such as `..%2Fusers%3F` could aim stream, detail and progress requests elsewhere in Audiobookshelf the same way. Only a book's cover is fetched now, and a book id is letters, digits, `_` and `-` only.
- **The first-run setup status checks sign-in as every other route does.** It took refresh tokens, stream tickets and tokens revoked by a password change as a sign-in.
- **Search no longer shows other people's shows.** Podcast and episode search read every show on the server, so a member saw the shows other users follow. Results now come only from the shows you follow.
- `transformers` bumped from 4.57.6 to 5.10.4 in both `services/audio-analyzer-clap/requirements.txt` and the all-in-one image's runtime pip install. Fixes CVE-2026-4372, CVE-2026-5241 and CVE-2026-9856 (model-loading RCE class). The gate asserts bit-identical output (mel filter bank, window, mel spectrograms, 512-d audio and text embeddings, token ids — all identical on the shipped fixtures). The sha-gated ONNX export stage keeps its own pin on 4.57.6 (the export is torch-based and would not load a newer release under the same condition). The security nightly's "Dependency & Secret Scan" now reports zero HIGH/CRITICAL findings.
- **Next.js 16.4.1** closes two critical flaws that let anyone, signed in or not, run code on the server: one in image optimisation (GHSA-2464-fhr4-w9xw), one in the `use cache` path (GHSA-673q-mjm6-r5xr), plus a denial of service (CVE-2026-94482).
- **Node 24.22.1** carries the fix for Node2Shell (CVE-2026-111497), remote code execution through malformed Brotli data, which Node's built-in `fetch` decodes; the image's system Brotli is Debian's patched build. The backend and frontend Dockerfiles that the compose files build move from Node 20 (end of life, never to be fixed) to Node 24.
- **Dependencies:** DOMPurify 3.4.17 (a critical sanitiser bypass), body-parser 1.20.9, multer 2.5.0, follow-redirects 1.16.2, undici 7.30.1, zod 4 (an unbounded-array denial of service; validation errors now list zod 4's issue objects under `details`), and OpenSSL 3.0.22-1~deb12u2 in the image.
- **The image is built from the project's own files only.** Test-run traces (which can hold sign-in tokens), local assistant folders and macOS metadata files are kept out of the Docker build context.
- **Resetting edited metadata needs an admin.** Editing an artist, album or song's metadata required one, but resetting it only required a sign-in, so any member could wipe an admin's edits. The web edit button shows only to admins too.
- **Soulseek connect and disconnect need an admin,** since they act on the server's one connection, shared by every listener. A downloaded file also can no longer land outside the music folder: the file-name cleanup let a name of exactly `..` through, so an artist and album named `..` (from a playlist being imported) wrote outside it. One rule now applies to every download path — characters filesystems refuse become `_`, a name that is only dots becomes `_`, everything else is kept ("...And You Will Know Us" keeps its dots) — and the result is checked to be inside the music folder.
- **The image no longer shares one SSL private key across pulls.** Debian's `ssl-cert` generated a key pair while the image built, so every pull shared it; Kima's Postgres has SSL off and never read it, so the pair is deleted. The CLAP analyzer's Python `bullmq` moves to 3.4.5, which pins msgpack 1.2.3, the fix for GHSA-j586-36cw-2gc2.

## [1.11.0] - 2026-10-12

### Added

- **The Stats page.** Everything on it is computed from your own listening: most-replayed tracks, the artists that carry half of everything you play, how much of your library has never been heard, and how habits shift between weeks, months, and all time. Play counts in the player come from the same listen definition; tracks never played say so instead of showing zero. Includes `verify-stats.ts` (67 independent cross-checks) and ten live end-to-end journeys covering the four destructive audit buttons with database-level verification.
- **An update window.** It opens on a note from Kevin and a short list of what's new; each line opens its own page with the buttons and links for it. The copy says plainly what each thing does.
- **Scrobbling to ListenBrainz, opt-in.** Plays are recorded locally as always; setting a ListenBrainz user token mirrors each play to ListenBrainz's open API. Fire-and-forget: never awaited, rejections logged, no token means skipped, a ListenBrainz outage cannot fail a play or touch stats. The token is stored encrypted.
- **Similar artists rebuilt for discovery.** Candidates come from ListenBrainz's similar-artists data first (the same as its artist pages; free, no key, no account), with Deezer related artists as fallback; your library re-ranks the merged list by up to ±0.1 on the same matching as the vibe features, so taste leans yours without hiding anyone. Artists not in your library are flagged `inLibrary: false` so they can be offered for download.
- **Track identification without ISRC.** A file's own MusicBrainz recording tag answers first; then its album's tracklist (one request answers every song on the album, the earliest official release, and on a compilation the song credited to the track's artist), a title-checked MusicBrainz name search, and AcoustID fingerprint lookup (fpcalc) for the rest. Resolution outcomes are counted per path so the mix is observable.
- **A queue-length setting** in Settings > Playback (default 10000, min 100, max 100000).
- **A public vibe feed, off by default.** With `KIMA_PUBLIC_VIBE=true`, a token and a username set (see `.env.example`), `/api/public/vibe` serves the owned library as one gzipped export (positions, moods, nearest tracks; suggested albums and missing files are left out) and that user's listening as it happens: play, pause, seek, skip, stop and up-next, from the web player and from Subsonic clients' now-playing. That user gets a "Share what I'm playing" switch under Settings → Scrobbling; off, the feed reads `hidden` and drops their plays until it is turned back on. Subsonic clients do not report pausing, so a paused phone app reads as playing until the track's length plus 30 seconds has passed, then stopped. Without the variable the routes do not exist.
- **The vibe analyzer is now ONNX** — torch-free, reproducible from public sources. The audio and text ONNX exports are built from the public `laion/clap-htsat-unfused` checkpoint and verified against fixed hashes at build time; the mel-spectrogram path is vendored as pure numpy so the stack runs without torch. Sound vectors from 1.10 came from a different model under the same name, so they are made again on upgrade.
- **A choice about your saved mood mix.** Moods were being read backwards, so a mood mix saved before 1.11 was picked from the wrong values. The release window asks what to do with it: rebuild it, keep it, or save it as an ordinary playlist (saving and rebuilding can be combined). A mix saved under a mood 1.11 removed (High Energy, Focus Mode, Deep Feels, Acoustic Vibes) can no longer be shown, so it offers save-as-playlist or remove instead, and is asked about again on the next visit until answered. Nothing is deleted until the user chooses.
- **NVIDIA GPU, opt-in.** Two switches in Settings, one for vibe embeddings and one for audio analysis, so you choose which steps use the GPU. The first switch turned on downloads about 2 GB of pinned packages into the data folder (about 3.4 GB on disk); they are removed when both are off, so nobody who leaves them off pays in image size or behaviour. Flip a switch and, within about a minute, the analyzer it belongs to finishes the songs it is on and restarts itself on or off the GPU. Audio analysis on the GPU is checked against the CPU's answers at every start; if it disagrees, or fails mid-run, analysis runs on the CPU. Settings says when a switch is still applying, when the GPU session fell back to the CPU, and when the analyzer that does the download is not running.
- **Wipe and re-run enrichment.** Admins can clear what enrichment worked out (audio analysis, vibe data, the vibe map, artist bios, genres and similar artists) and run the whole library through the engine again, from the 1.11 window or Settings under Library Enrichment. The library, which recording and artist each file is, artist images, playlists, plays, likes and edits stay.
- **A fifth enrichment step, Similarity.** It runs after vibe embeddings, computes each track's feel once, keeps the library's matching statistics current and lays out the vibe map; Settings shows its progress. A newly embedded track joins matching and the map when the step has run (seconds while enrichment is busy).

### Changed

- **Vibe matching uses sound, feel and artist genre.** Similar tracks, recommendations from a track, Alchemy, Song Path, the public export's nearest tracks and the similar-artists re-rank now share one formula: how a track sounds (CLAP), how it feels (valence and arousal read from the sound and set against your own library's range, weight 0.25), and its artist's MusicBrainz genres (weight 0.25, counted only between different artists). Every list holds at most 2 tracks per album and 4 per artist. Text search still matches on sound alone; radio stations and artist radio are unchanged. The feel weights are derived from the DEAM dataset and licensed separately (see the README).
- **Song Path answers 400 for a track that has not been analysed yet.** It answered 500.
- **The vibe map is a picture of the matching.** Each track sits where the same formula places it among its closest matches (sound, feel and artist genre), laid out by UMAP's published method in Kima's own code; on a 9,027-track library 68% of each track's 10 closest matches sit among its 50 nearest stars. The similarity step lays a library's map out once and then places each new track among the others: a track that has a place never moves, and every server computes the same map. The page only draws it. The home view frames the map on any screen, phone included.
- **The vibe map opens without mood names.** The tag button shows them; the choice is remembered.
- **The vibe map looks like a universe.** Each song is a crisp star, a bright few over a faint many; a very faint glow sits behind everything and sparse stars in the far distance give it depth, as in Kima v2's galaxy. Songs stay exactly where the matching places them; the fog around clusters and the coloured glow on them are gone.
- **A phone on its side gets more room.** On short landscape screens the top bar, the bottom bar (icon beside its label) and the mini player are slimmer on every page, so the content shows about 180 px instead of 110.
- **The vibe map on phones is rebuilt.** Search across the top with the two map buttons beside it, the moods in one row under it, Song Path and Blend on the right edge in thumb reach, and a sheet that shows only its handle until you pick a song. Song Path from the toolbar and from a song are now the same feature.
- **Lyrics scroll inside their own box.** Opening them no longer slides the whole app sideways.
- **Everything is lowercase.** Every page, menu, dialog, tooltip and dropdown shows lowercase text, as in Kima v2. Typed, copied and submitted text keeps its case, and keys, codes and addresses show exactly as they are.
- **Lyrics open inside the full-screen player on desktop.** The button opened them in the side panel, behind the player.
- **Audio analysis keeps every worker busy.** Workers take the next track as soon as they finish one; before, they took tracks ten at a time and waited for the slowest, so at most ten were ever busy. Moving the workers slider while enrichment runs no longer caps it at 8.
- **Audio analysis runs MusiCNN on ONNX Runtime, without TensorFlow.** The models are Essentia's own, converted when the image is built; the build fails unless they give Essentia's answers (on 16 library tracks the stored values agree within 0.000004). The image no longer carries two copies of TensorFlow.
- **Sound vectors take one model call per track** instead of five.
- **The new Kima mark.** The logo in the app is the waveform in the new gradient, amber at the top through rose and violet to azure, its colour gently shifting like the mobile app's; still when the system asks for reduced motion.
- **Last.fm is gone, replaced everywhere.** No API keys, no account, nothing to configure:
  - Similar artists: ListenBrainz → Deezer → local audio re-rank (above).
  - Artist name resolution (aliases, misspellings): MusicBrainz.
  - Track genres ("mood tags"): MusicBrainz recording genres.
  - Artist biographies: Wikidata.
  - Artwork: Deezer → Cover Art Archive → Fanart for albums; Fanart → Deezer for artists.
  - Discover charts: ListenBrainz sitewide top artists.
  - Identification: the file's MusicBrainz tag → the album's tracklist → MusicBrainz name search (title-checked) → AcoustID fingerprint.
  - Scrobbling: optional ListenBrainz mirror; local play tracking needs nothing.
- **Database:** `Track.lastfmTags` is dropped: since the Last.fm service was deleted it held MusicBrainz genre tags, which now live in the genre tables. Four dead Last.fm columns are dropped from `SystemSettings`, and so are the nightly-only `publicVibeEnabled` and `publicVibeUserId` (the public feed is configured by environment variables now). If you keep dashboards or scripts against `lastfmTags`, point them at the genre tables.
- **The galaxy map is the only vibe view.** The old Map view (deck.gl grid) and its toggle are gone; the Vibe page renders the 3D galaxy on every screen. Clicking a star shows that song over the right side of the map, with its moods, energy and valence and Play, Match Vibe, Similar and Song Path, and the map stays clickable around it; on phones the song opens in a sheet at the bottom. The former "you" star and its neighbour highlight are gone.

### Removed

- **The old map positions.** Migration `matching_map` drops the three position columns on `track_embeddings` and the map's Redis copy is no longer kept; the similarity step lays every library out again from its own data.
- **API routes nothing in Kima calls.** Scripts that used them need updating: the old manual enrichment controls under `/api/enrichment` (`/start`, `/full`, `/skip`, the four `/reset-*` routes, `/repair-covers`, `/settings` and `DELETE /failures`); `/api/analysis/start`, `/status`, `/features`, `/analyze/:trackId` and `/vibe/retry`; `/api/listening-state`; `/api/mixes/mood` with its presets and saved preferences (the mood mixer's `/api/mixes/mood/buckets` routes stay); `/api/browse/radios` and `/api/browse/genres`; `/api/homepage/genres` and `/top-podcasts`; `/api/search/genres`; `/api/podcasts/sync-covers`; `/api/downloads/keep-track`; `/api/audiobooks/debug-series`; the queue-cleaner start, stop and status routes (stuck Discover batches and Spotify imports are now recovered on a schedule); and `/api/system-settings/test-lastfm`. The Subsonic API, share links and the public vibe feed are unchanged.
- **The iOS audio debug log**, its page and its upload route.
- **Two settings nothing could use:** `User.moodMixParams`, written only by the removed `/api/mixes/mood` routes, and the Lidarr bundle size limit, which no screen could set; a bundle is grabbed whatever its size.
- **Mood radio's tag fallback.** A mood other than the five moods, high-energy, acoustic and instrumental now answers 400 instead of an empty station.
- **`CLAP_SLEEP_INTERVAL` and `AUDIO_ANALYSIS_INTERVAL`.** Neither changed anything; the analyzers wait on their queues (`AUDIO_BRPOP_TIMEOUT` still sets how long).
- **Artwork consolidation.** `backend/src/services/artwork.ts` is the single artwork door; the four previous call paths (including `imageProvider.ts`) are absorbed into it. Each of albums and artists walks one ordered source list and takes the first real answer; a source that throws is not evidence of absence.

### Fixed

- **Audio analysis reads stereo correctly.** Tempo, key, energy and the mood scores were computed from a garbled signal; a re-run of enrichment recomputes them.
- **Enrichment restarts after Stop, and after a server restart.** Run Enrichment and wipe and re-run lift a stop or pause; a restart no longer blocks enrichment for up to four hours.
- **ListenBrainz receives your listens.** Plays were sent in a format ListenBrainz rejects.
- **Spotify playlist imports find songs that arrive later** for artists with many tracks or multi-word names, and no longer add another artist's song with the same short title.
- **Radio, shuffle and the Similar Artists mix skip missing or broken files.**
- **A cover or picture that failed to load is retried** instead of being remembered as "none" for a day; the Popular Artists row on Home shows pictures.
- **Soulseek: the Test button works for slskd setups**, and download preferences are no longer greyed out for them.
- **A wrong password or 2FA code says so** instead of "Not authenticated".
- **Copy buttons work on plain-http installs** (recovery codes, Subsonic tokens, share links).
- **Queue buttons show on phones and to keyboard users.**
- **The same song played twice in a row counts twice.**
- **Vibe map:** Blend's buttons stay reachable on short screens; song path and similar say why they failed; Escape closes Song Path and Blend; vibe queues always play in order; the camera no longer jumps home when the window is resized.
- **Songs are matched to the right recording.** Every way Kima identifies a song (its ISRC, its album's tracklist, a name search, its audio fingerprint) now checks the title, the version (remix, live, acoustic...), the artist and the length before accepting an answer; before, an ISRC or a name search took the first hit. A file's own MusicBrainz recording tag is used first. Wipe and re-run checks every song again.
- **An artist's MusicBrainz id comes from the right tag.** When the artist name came from the album-artist tag, the id was taken from the track-artist tag. An artist whose stored id belongs to someone else loses it, with the bio, genres and similar artists that came with it; local artist images stay.
- **A failed Wikidata lookup keeps the artist's bio** instead of replacing it and remembering the failure for 30 days.
- **Artists with more than 100 releases** have their whole catalogue checked.
- **A late or repeated report from an analyzer can no longer overwrite a finished step**, and retrying failed analysis or rebuilding embeddings no longer reopens tracks whose files are missing.
- **Audio analysis measures what it says.** Mono files are analysed at their real level (they were read 3 dB quiet); loudness is EBU R128 loudness and loudness range; danceability comes from the danceability model; silence and tracks under 3 seconds get no tempo, key or mood instead of made-up ones. Older analyses are redone on upgrade.
- **A song whose audio can't be read in full gets no sound vector** and is retried, instead of a vector averaged from the parts that loaded.
- **Analysis and sound-vector times are stored correctly** on servers whose clock is not set to UTC (they were 5 hours off).
- **Audio analysis listens to the end of each song.** It reads the last 90 seconds, where songs build to, instead of the first 90.
- **Audio analysis never stores guesses.** If the analysis models are missing or fail, the song is retried instead of being given moods, valence and danceability estimated from its key and tempo.
- **Enrichment finishes instead of starting over.** A song's identification is no longer handed out again after 30 seconds while it waits its turn, a job handed out again does no work, and waiting for an outside service no longer counts as a failed try. Only real failures use up a song's four tries.
- **An artist whose lookup keeps failing stops being retried every cycle** after four failures, and an artist left half-done by a restart is picked up again. A failed similar-artists source no longer wipes the similar artists already stored.
- **A malformed MusicBrainz id in a file's tags is ignored** rather than sent to MusicBrainz and Wikidata.
- **A song whose fingerprint can't be made is still identified** by its tags and a name search; it was closed unidentified.
- **An artist is asked again after a MusicBrainz outage** instead of being marked done without its genres.
- **Upgrading works on a database Kima's user doesn't own** (an external Postgres); the clock setting falls back to the user's own.
- **Sound-vector building keeps up with the worker slider.** Raising workers past the count set at startup exhausted the analyzer's database connections and wedged songs mid-embed; the pool now follows the live slider, always kept under the server's own connection limit.
- **The sound-vector stage starts and stays running.** A refactor stopped its worker 125 milliseconds after launch and the progress ledger froze without an error; it was proven running again at concurrency 16 and 24.
- **GPU switches appear only where a GPU can exist** — Linux with an NVIDIA card the server can see. They were offered on every platform and did nothing elsewhere.
- **The app opens in browsers that block storage.** Private-mode and blocked-storage browsers crashed the API client on load; sign-in now keeps working in memory and the app opens.
- **A song's genres are its recording's own MusicBrainz genres** whichever way it was identified; songs identified from their album's tracklist were given crowd tags or, without them, the album's genres. Spotify playlist import and shared links pick MusicBrainz's recording by title, version, artist and length too, instead of taking its first answer. On upgrade each album's tracklist is fetched once more (two MusicBrainz requests per album).
- **Enrichment says it is finished only when it is.** It waited for neither identification answers due a retry nor artists still being looked up, and a question someone set aside counted as still to do, which also kept the vibe map from being laid out.
- **Audio analysis reads the real end of a song** when the file's header gives a shorter length than the audio has.
- **Mood tags read what was measured.** A song whose tempo could not be read was tagged slow, and a valence or energy of exactly 0 was read as middling, so those songs missed "sad" and "calm".
- **A vibe started from the map shows its match score** in the full player, as one started from the player does.
- **One song preview plays at a time on every page,** and the main player resumes when a preview stops, ends or fails; a preview that could not play left it paused.
- **Removing a podcast that fails says so** instead of doing nothing.
- **Carousel arrows and track play buttons show for the keyboard,** not only for the mouse; the previous and next episode rows are buttons.
- **A second "Sync library" press within five seconds is no longer silently ignored.** The server already refuses a scan while one is running.
- **The activity panel's tabs have names.** Screen readers heard only the unread count ("15"); each tab is now named and says whether it is open, and the panel toggle points at the panel it opens on desktop.
- **A file that cannot be read is no longer counted as added.** The scan counted every new file before reading it, so an unreadable file showed up as "added" on every scan while never reaching the library. It now counts only as an error.
- **Podcast subscribe returns 422 on an unreadable feed, not 500.**

### Security

- **Next.js 16.3.8 and proxy-addr 2.0.8.** Patch updates for published advisories: Next.js 16.0 to 16.3.7, and proxy-addr's client-address check, which IPv4-mapped IPv6 addresses could get past. The production dependencies of both apps now audit clean.

### Infrastructure

- **The public export's nearest-track lists are computed in a worker thread**, and one export builds at a time: a library change during a build is built once that build ends.
- **Enrichment hardening.** Failed status is genuine (crash-safe boot, honest route responses), the false-heartbeat hang class is gone, and a corrupted file can no longer disable all embeddings.
- **Backend route tests keep one server per test app.** Handed a bare app, supertest opened a new server on a fresh port for every request; under parallel workers a request sometimes reached the wrong socket and the suite failed on a different test each time (a 303 or 404 from another app, or an HTTP parse error). A test app now keeps one server until its file finishes.
- **A gate journey file for the features the walkthrough never touched:** the notification tray, ListenBrainz scrobbling, the public library export and live feed, the GPU switch, and the release window.
- **Migrations for upgraders from 1.10:** 44 of them, applied automatically by `npm run db:migrate` on deploy. Among them: the track-embeddings constraint repair restores the primary key, foreign key, HNSW index and model-version index; `matching_engine` adds the similarity step's tables; `matching_map` drops the old map position columns; `analysis_v4` and `sound_vector_label` have every song analysed and given a sound vector again; `database_clock_utc` sets the database clock to UTC. The boot-time fake migration rows the old Dockerfile wrote are gone.

## [1.10.1] - 2026-08-25

### Added

- **A window that tells you what changed, and asks before it assumes.** After an update, Kima shows the release once: what changed, anything you can run, and anything it needs permission for. Closing it is a real answer — every permission you did not touch is recorded as declined, at its default, which is always off. Nothing is left blank for later code to read as a yes. A permission you did switch on survives closing the window; it is not a retraction.
- **A one-off repair for play history recorded under the old rule.** Offered in that window and permanently in Settings. It looks first and shows what it found: how many plays it can prove were skips, how many it cannot tell about, and a sample of the actual rows. Only then does a button appear that removes anything.

  The evidence is the gap to the next play. A play followed eight seconds later by another ran for at most eight seconds, whatever else was happening — so it cannot have met the threshold. A *long* gap proves nothing either way, so those are kept, along with the last play of every session, which has nothing following it to bound it. On a test history of 1,700 plays built from 836 deliberate skips, it found 836 and misclassified none of the real listening.

### Changed

- **A play now means somebody listened.** A `Play` row was written the moment the stream endpoint was hit, so skipping through an album recorded a play for every track and nobody had heard any of them — and that history feeds the vibe profile, recently-played and the decay model. The rule is now Last.fm's, restated verbatim by ListenBrainz: longer than 30 seconds, and played for half its length or four minutes, whichever comes first.

  The stream endpoint records nothing at all — requesting bytes is not listening. The web player measures real listening and reports it, the server decides, and a track whose length is unknown gets the four-minute bound rather than a free pass, so never scanning a file is not the cheapest way to log a play. Repeats inside five minutes collapse to one. Subsonic clients keep choosing their own moment to scrobble, which is what the contract says, but the 30-second floor is enforced server-side whatever a client claims.

  Existing rows are still stream-starts. The decay model fades them out on its own, and `Play.source` still distinguishes the Subsonic ones if you ever want to audit the cutover.


## [1.10.0] - 2026-08-23
### Added

- **Playlists can be reordered by drag.** The playlist detail page now has a GripVertical drag handle plus ChevronUp/ChevronDown move-up/move-down buttons on every track row; order persists via the existing lexoRank backend (`PATCH /playlists/:id/items/:itemId/move`) and syncs to other tabs and devices over the `playlist:updated` SSE live-update channel (TanStack Query invalidation on both `["playlists"]` and `["playlist", id]`).

### Fixed
- **iOS background audio holds through interruptions and track changes.** Playback no longer dies after a call, Siri, a notification, or toggling earbuds/headphones, and the multi-second gap between tracks no longer strands the player. The AudioContext now resumes alongside (not before) `play()` so the iOS autoplay grant is preserved on auto-advance; a load-deadline timer covers the inter-track `loading` window the recovery ladder previously ignored; the audio session re-arms on foreground and route changes; and the lock-screen transport reflects buffering state.
- **Collections pagination buttons stay enabled during fetches.** The albums and tracks tabs now use `placeholderData` like the artists tab, so page buttons remain interactive while data loads — no more "work then stop, never the same page" lockup.
- **API requests now time out after 30 seconds with streaming exemptions.** Ordinary JSON calls get a default `AbortSignal.timeout(30_000)`; audio streaming (`/stream`), SSE events (`/api/events`), and blob/arrayBuffer responses opt out via `noTimeout: true` so legitimate long streams are not killed. Server-side timeout=0 for streams is preserved.
- **Audiobookshelf sync no longer imports books whose files are missing on the server.** Items flagged `isMissing` by Audiobookshelf are skipped during sync (backend `audiobookshelf.ts:453`), so deleted collections (e.g. a removed Blinkist library) no longer leave hundreds of unplayable entries in the library.
- **Album identity merges only case/punctuation variants, not editions.** Albums that differ just by letter case, punctuation, or accents (e.g. "3D" and "3‐D") collapse into one; remasters, deluxe/anniversary editions, and remixes remain separate albums.
- **Playlist tracks show their title and artist again.** The drag-to-reorder work above added a column for the handle, taking the track table to five columns, but the handle was placed inside the play button's existing cell — so each row still emitted four children into a five-column grid. Everything shifted one column left: the title and artist block was squeezed into the 24px handle column and truncated to nothing, and the album appeared under the "Title" heading. The handle only renders for a playlist's owner, so it shares the play button's cell by design; the grid is now four columns to match, and the header and rows read their track from one shared constant so they cannot drift apart again.
- **Albums you already own as a deluxe or remastered edition are no longer downloaded a second time.** The check that answers "do we already have this album?" before a download was sharing its title comparison with the library's album-grouping rule. When grouping changed so that a remaster and its original stay separate albums (above), the download check silently inherited that and began reporting every deluxe-only album as missing. It now derives its own comparison -- edition wording is stripped before matching -- so the two rules can change independently. The earlier substring defect stays fixed: owning "Trance" still does not count as owning "Trust In Trance".

### Security

- **Every known high-severity dependency advisory is resolved.** A Trivy scan of this commit found 36 of them; all 36 are now gone. The two that mattered most: Next.js moved from 16.2.2 to 16.3.2, clearing eleven separate advisories, and axios moved from 1.13.6 to 1.19.0, clearing ten. Also updated: `sharp` 0.34.5 to 0.35.3 (image-parsing flaws inherited from libvips), `multer`, and the transitive `postcss`, `nanoid`, `brace-expansion`, `form-data`, `ip-address` and `fast-xml-builder`.
- **The weekly dependency check now catches things.** It ran `npm audit --audit-level=critical`, and the repo had zero critical advisories and 36 high ones -- so it passed clean every week while Next.js sat on eleven of them. It is now a Trivy scan that reads both lockfiles and the Python requirements in one pass, looks for committed secrets at the same time, and fails on anything high or critical that has a fix published. Findings with no fix available are printed rather than gated, and anything deliberately accepted is written down in `.trivyignore` with the reason.
- **Copying a header from an upstream audio stream can no longer crash a response.** The podcast, audiobook, artist-preview and playlist-preview routes proxy an upstream stream and copy its `Content-Length` and `Content-Type` onto their own reply. axios can hand back a header as a bare `true` (a header sent with no value), which Node rejects at runtime. All eleven of those copies now go through one narrowing helper that maps every shape axios can produce onto something Node accepts.

### Changed

- **Next track is pre-transcoded during playback** so non-original-quality transitions don't stall on a cold cache.
- **The audiobook detail view no longer hits Audiobookshelf on every page load.** Sections are computed and validated once at sync and served from cache, removing a per-request round-trip and the live-fetch/lazy-fill path.
- **Preview images are published on demand instead of every night.** The nightly job that pushed a two-architecture image to Docker Hub is gone; it had been failing for eleven consecutive nights without anyone noticing, because nothing watched it. In its place is a pre-release channel you trigger yourself -- push the `prerelease` branch or press the button on the Actions tab -- which publishes only to this repository's GitHub Container Registry as `:preview`. Docker Hub stays reserved for version tags. The preview still builds both architectures on purpose: the ARM leg is the one that breaks release builds, so proving it before tagging is the point.
- **A pull request builds the release image once instead of twice.** The security end-to-end suite was rebuilding the same image the PR checks had already built; it now runs on the weekly schedule and on demand.
- **The 303 frontend unit tests now run in CI.** Nothing in any workflow had ever referenced them.
- **A preview build now says so in the interface.** It renders as `v1.10.0-preview` instead of a bare version number, so a screenshot or a bug report carries the channel it came from and nobody mistakes a preview for a release. A locally built stack labels itself `-dev`; a tagged release still shows a bare version.
- **The docs no longer point at a Docker Hub tag that has stopped moving.** The README offered `chevron7locked/kima:nightly` as the development channel and described it as built on every push to main, which was wrong on both counts even before the nightly build was retired -- it ran on a 4am timer, and it had been failing since 2026-08-12. The release-channels section now describes the preview channel on GitHub's registry and says plainly that the old tag is retired. `CONTRIBUTING.md` and the bug-report template are corrected to match.
- **Frontend lint passes again, with no rules relaxed to get there.** `npm run lint` had been failing since before v1.9.0 -- 37 problems, mostly React Compiler rules flagging pre-existing patterns -- which made the CI lint job a permanent red light that a genuinely new error could hide behind. All 37 are gone: six belonged to throwaway debug scripts that were deleted, the Next upgrade above cleared most of the React Compiler findings, two `prefer-const` errors were auto-fixed, and one real defect was fixed by hand. That last one was in the collection page, where `setGridKey` was read by two effects declared above the `useState` that creates it -- correct at runtime, since an effect body runs long after the component function does, but a temporal-dead-zone reference as written and one refactor away from a genuine `ReferenceError`. The state declaration now sits above its users.

## [1.9.0] - 2026-06-15

A reliability release built around a ground-up rewrite of the audio playback engine. After an end-to-end audit of the player turned up 30 issues across the frontend and backend, the tangle of overlapping recovery mechanisms was replaced with a single, predictable engine; audiobooks became proper sessions; and a long-dead podcast auto-refresh was brought back. Several settings that looked functional but did nothing now actually work.

### Changed

- **The audio player is now driven by one state machine instead of four competing recovery mechanisms.** The old controller had a 3-second stall watchdog, a 10-second stall grace, a network-retry loop, and a reload-on-error path all running at once with inconsistent thresholds. They are replaced by a single engine with one recovery ladder: every wait has a deadline, every state has a way out, and the play/pause button is never disabled -- so the "endless spinner you can't even pause" state is no longer possible. iOS's noisy `stalled` event (which fired over a thousand times during healthy playback in a real trace) is now ignored entirely.
- **Audiobooks are handled as sessions, not loose URLs.** All book-time math goes through one place backed by a verified per-file track map, so a multi-file book can no longer seek to the wrong file or mark itself finished partway through.

### Fixed

- **Multi-file audiobooks could wipe your place and mark themselves finished.** Started from the series or list page, a multi-file book had no file map, so it seeked the first file to a book-absolute position, hit the end, and the player treated that as "book complete" -- overwriting saved progress. The track map is now cached server-side and carried on every surface, and a book is never marked finished without a confirmed last file.
- **Chapter taps did nothing when the book wasn't already playing.** Tapping a chapter started playback and then seeked against state that hadn't committed yet, so the seek was discarded. The chapter position now rides the load itself.
- **Podcasts stopped pulling new episodes.** A corrupted background job left a stuck marker that silently blocked every future refresh; the refresh button appeared to work but couldn't dislodge it. Failed jobs are now cleared so a refresh can recover, and a refresh that fails backs off instead of retrying in a tight loop. The same dedup trap was fixed on the artist, track, and embedding queues.
- **Pausing from the lock screen could un-pause itself when you reopened the app.** A lock-screen pause wasn't recorded as a deliberate pause, so the next time the app came to the foreground it resumed on its own (and could play through the speaker if earbuds had been removed). Lock-screen pause is now a real pause and is respected.
- **A long-idle session could stop playing after about a day.** The stream token expired and the next request failed silently; the player now refreshes the token before it expires and recovers a stream at its saved position instead of tearing down. A transient network blip no longer logs you out.
- **Subsonic "star" could silently fail.** A third-party app could star a track that never saved because every error was swallowed and success was reported regardless. Genuine failures now surface; missing tracks are skipped; partial successes are kept.
- **"Clear Caches" did nothing.** The handler used the wrong Redis client API and threw on every call. It now works and clears all rebuildable caches while leaving queue and control-plane state untouched.

### Added

- **Settings that used to be inert now work.** The transcode-cache-size slider is honored on restart, and the "Auto sync library" toggle now drives a periodic library scan (every 6 hours) so music added outside the download pipeline gets picked up automatically.

### Backend

- Stream lifecycle hardening: removed a per-user stream cap that could truncate the track you were listening to; added server socket timeouts so dead mobile connections can't accumulate; bounded the Audiobookshelf proxy with a real timeout and cached its track lookups so seeks stop paying a round-trip each; ran transcodes through a real concurrency queue with a kill-switch; aligned HTTP range handling (416 vs full-file) across the music, audiobook, podcast, share, and Subsonic routes; and shortened the year-long cache header so a replaced file isn't served stale.

## [1.8.2] - 2026-06-10

A playback-reliability release: faster track starts, audiobook progress that survives backgrounding and updates, and a round of audiobook and podcast fixes.

### Fixed

- **iOS audiobooks lost their place after an app update or a long screen-off session**: progress was saved off the `timeupdate` event, which iOS throttles when the PWA is backgrounded, so a screen-off listening session was never checkpointed and reverted to where the screen was locked. Progress now saves on a 15-second wall-clock timer while playing, independent of the throttled event.
- **An iOS interruption (call/notification) could leave audio paused, and audio could restart through the speaker after pulling earbuds**: an auto-resume-after-interruption attempt was removed after a device trace proved its safeguard could not work (iOS never emits the route-change event the guard relied on, so it could not tell an earbud unplug from an interruption ending). The audio session is still re-claimed when an interruption ends, but playback is never auto-restarted, so the earbud-to-speaker case cannot occur.
- **Slow track starts**: the streaming route did play-history logging and a settings lookup before sending the first byte. Those now run in parallel and in the background, so playback starts sooner. Default quality with no settings row is now `original` (no transcode) to match the schema default.
- **Audiobook seek past the end of a file returned a 500**: a seek using a stale file size made Audiobookshelf return 416, which surfaced as a server error. It now returns a clean 416 instead of piping an error body to the player.
- **Mis-cataloged Audiobookshelf libraries imported as a single multi-thousand-hour "audiobook"**: sync now skips items with more than 1000 audio files, which are libraries mistaken for one book (they broke seeking and the player).
- **Podcast detail page stuck on an infinite loading spinner (#168)**: a slow or unreachable feed hung the preview request with no error. The preview is now time-bounded on both ends, so a slow feed returns partial data and a dead feed surfaces an error instead of spinning forever.

## [1.8.1] - 2026-06-05

### Added

- **Optional slskd backend for Soulseek (#205, by gossip31)**: a `soulseekMode` setting routes Soulseek through an external [slskd](https://github.com/slskd/slskd) instance instead of the built-in client. slskd holds its own Soulseek account, so this mode needs no Kima-side username or password. The built-in client stays the default and is unchanged.

### Fixed

- **Audio analyzer crash-loop on corrupt files (#204, by gossip31)**: a handful of malformed files take an uncatchable native crash inside Essentia's decoder, which kills the worker before the failure can be counted, so those files looped forever and each crash left a large core dump behind. An ffmpeg integrity probe now screens files before Essentia decodes them, so a bad one fails cleanly and quarantines after the normal retry limit. As a backstop, the stale-processing recovery counts a worker crash as a retry, so any crash the probe can't predict still quarantines instead of looping.

## [1.8.0] - 2026-06-04

iOS playback reliability rebuilt from a stable baseline, Vibe search hardened against Redis pressure, the first phase of the Discover Weekly correctness rework, and a dependency pin that unbreaks the build.

### Added

- **iOS audio diagnostics**: the installed iOS PWA keeps a small rolling log of audio events on your own server to make playback bug reports actionable. Bounded and on-device; groundwork for a forthcoming general support-bundle export.

### Fixed

- **iOS earbud / lock-screen resume produced no audio and lost the session to another app**: three successive patches on the iOS AudioContext backgrounding bridge had compounded into a regression -- the worst awaited the context resume before `audio.play()` and returned early on a non-running context, so an earbud/lock-screen resume did nothing and, after a few attempts, iOS handed the audio session to the next app (a sleep-sounds app would start playing). The three patches were reverted to the proven bridge baseline (resume the context in parallel, always attempt `audio.play()`, gesture preserved), and the real gaps were fixed on top: the "playback" audio-session category is re-claimed on every explicit resume (not just the first), so iOS can't leave it with an app that grabbed it during an interruption, and an AudioContext `statechange` listener re-claims it when the OS ends an interruption. No background auto-resume was added, so the v1.7.12 earbud-unplug-through-speaker regression stays fixed. Installed iOS PWA only.
- **Vibe text search crashed with "Stream isn't writeable" under load (#197)**: the text-embedding Redis bridge inherited the shared client's fail-fast options (`enableOfflineQueue:false`), so it threw whenever a connection was mid-reconnect, and a rejected promise was cached -- breaking Vibe search until restart. The first fix hardened only the subscriber; this hardens the whole path: the publisher uses its own buffered connection, dead connections are cleaned up instead of leaking or silently dropping responses, subscribe and publish are time-bounded so an unreachable Redis fails fast instead of hanging, analyzer failures are rejected cleanly instead of 500ing, and the analyzer reports internal errors immediately.
- **Release build broke on a `transformers` update**: `transformers` was unpinned and resolved to a version that needs a newer `torch` than the pinned `torch==2.5.1` (it references `torch.float8_e8m0fnu`, added in torch 2.7), failing the analyzer image build. Pinned to `transformers==5.8.1`, the version proven against torch 2.5.1.
- **Discover Weekly never showed (and silently auto-deleted) the generated playlist -- Phase 1 of the rework**: the Sunday cron tagged records with the *ending* week, so `GET /current` (which looked for the current week with exact equality) found nothing, and the next run's cleanup then deleted the invisible records. This phase fixes the core correctness path (no schema migration): generation now tags the upcoming week via a centralized week helper; the cron moves to Monday 05:00 with a dedup key aligned to the batch week; `/current` resolves from the latest completed batch (bounded, with a `stale` flag) so drifted records are visible; `buildFinalPlaylist` marks the batch failed on a transaction error instead of hanging in `scanning`; retry-unavailable routes through the shared completion flow so retried albums actually enter the playlist; cancelling a batch marks it `failed` (not a false "successful empty week"); album deletes are wrapped in transactions with an atomic claim guard so a concurrent "like" can't lose its album (and `/like` is symmetric); a same-`rgMbid` `LIBRARY` album is never deleted; and the BullMQ job hash is cleared before re-enqueue so a retry after a failure isn't silently dropped. `TZ=UTC` is pinned for deterministic week math.

## [1.7.15] - 2026-06-01

A frontend quality and UX overhaul (accessibility, theming, and UX refinements) plus two playback fixes.

### Added

- **Collection "Refine" panel**: filtering, sorting, and items-per-page are consolidated into one popover, with clearer "In your library" vs "Recommended" labels.
- **Mobile vibe track operations**: match-vibe, find-similar, and Song Path are now reachable on touch via a panel sheet; the vibe map gained a first-run hint, and "Drift" was renamed "Song Path" with outcome-focused tooltips.
- **Discover Weekly clarity**: a clearer generate CTA, disk-usage disclosure before generation, and two-phase progress.
- **Safer destructive settings**: cache/enrichment resets now require a confirmation dialog; maintenance actions are grouped and section labels corrected.
- **Onboarding**: per-integration test/result state and clearer admin-account vs integration copy.
- **Playlist virtualization**: large playlists render a windowed subset of rows (load-tested ~33,700 -> ~1,260 DOM nodes for a 1,000-track playlist) for smooth scrolling.
- **Mini-player gesture hint**: a one-time hint explains the swipe gestures (behavior unchanged).

### Fixed

- **iOS playback stopping after almost every song when backgrounded**: the silent-playback watchdog (added in v1.7.13) was armed on every automatic track transition and judged "silent" purely from whether a `timeupdate` event arrived within 2.5s. iOS throttles that event when the installed PWA is backgrounded, so after most songs the watchdog wrongly paused healthy playback and surfaced a "Tap play to resume" error. It now judges liveness by `audio.currentTime` advancement, never tears down while the document is hidden, and only the genuine deep-suspension case (suspended/interrupted AudioContext) still prompts -- restored via an explicit foreground check. Installed iOS PWA only.
- **Desktop Discover settings / lyrics not opening in the rebuilt sidebar**: the desktop `UnifiedPanel` never read the externally-registered settings content, so the Discover settings gear (and lyrics) opened the panel to the activity feed instead of the settings. The panel now renders the registered content and returns to the feed on collapse. Pre-existing since the sidebar rewrite.
- **Keyboard focus squaring off rounded controls**: the global `:focus-visible` rule set `border-radius` on the focused element (not the outline), distorting circular and rounded buttons/modals on keyboard focus; removed (browsers already round the outline via `outline-offset`).
- **Library search silently capped at 10 results**; now renders all matches.
- **Real-bug batch**: an invisible refresh button (invalid color class), a dead `?tab=` link parameter, a non-functional queue drag handle, and several silently-swallowed errors (radio, podcasts) now surface.
- **Playlist scroll correctness**: the virtualizer offset is measured against the real scroll container and re-measured on reflow.
- `logout` return type corrected to `Promise<void>`; `aria-expanded` now stays in sync across every panel close path; removed a nested-interactive ARIA role on the mini-player.

### Changed

- **Accessibility (WCAG AA)**: muted text raised to 4.81:1 contrast, a global brand focus ring restored on keyboard navigation app-wide, ARIA labels/landmarks across remaining routes, and 44px minimum touch targets.
- **Brand color consolidated** to the official amber (`#fca200`); the legacy green accent was removed.
- **Internal theming**: hard-coded hex colors migrated to design tokens, and redundant tokens that merely aliased Tailwind values were dropped in favor of Tailwind utilities (no visual change).

## [1.7.14] - 2026-05-27

### Fixed

- **Podcast refresh silently stuck (#81)**: BullMQ retains completed-job hashes, so re-adding a refresh job with the same id was silently deduplicated and dropped. Completed jobs are now cleaned before re-queue, so podcast refresh works repeatedly.

## [1.7.13] - 2026-05-14

iOS audio reliability overhaul plus audiobook, Soulseek, and podcast fixes.

### Fixed

- **iOS audio survival and resume**: the audio element is bridged through an AudioContext to survive backgrounding; the next track's source is swapped synchronously on track-end to preserve the iOS autoplay grant; foreground resume uses a `wasPlaying` flag; AudioContext resume is awaited with silent-playback detection; and audio route-change pauses are now observable. Restored the standalone PWA on iOS so Safari chrome stops covering the UI.
- **Audiobook chapter ordering (#184)**: chapters/tracks are resolved by logical chapter number and sorted defensively by offset; sync failures now show the backend's actual error message.
- **Soulseek download errors (#192)**: errors propagate to the awaiting promise instead of crashing the backend; service-layer error listeners carry file context.
- **Podcasts (#168)**: an error UI is rendered instead of an infinite spinner, and state resets on navigation so errors don't stick across podcasts.

### Added

- **iOS audio forensics** (opt-in via `?ios_debug=1`): an audio-event ring buffer, MediaSession and lifecycle instrumentation, and a `/debug/ios-log` viewer with a backend archival endpoint.

### Changed

- Pinned Next.js to `^16.2.2` to match the container's resolved version.

## [1.7.12] - 2026-04-16

### Added

- **Persist UMAP map positions to the database**: The vibe galaxy map previously cached its UMAP projection in Redis with a 24h TTL; on every expiry (or container restart) the worker recomputed the full projection, taking ~30s on an 8k-track library. Persisting them avoids that recompute on every expiry, so they now live in `track_embeddings.map_x` / `map_y`. The map loader tries Redis first, then hydrates from the DB when at least 98% of embeddings have persisted positions (uncovered tracks get patched by `appendTrackToProjection` as they analyze), and only falls back to full UMAP recompute when coverage drops below that threshold. Cold-Redis hydrate is a single indexed join (~100ms) instead of a 30s worker run. The migration is a metadata-only `ADD COLUMN` on PG 11+, zero downtime, safe for `docker compose pull` on existing deployments.
- **Deezer as fallback source for podcast search**: iTunes Search API had an outage that broke all podcast discovery. The `/podcasts/discover/*` and `/search?type=podcasts` endpoints now fan out to both iTunes and Deezer in parallel via `Promise.allSettled` with title-based dedupe. Deezer results fill gaps when iTunes is down; iTunes results are preferred when available (they carry the `feedUrl` needed for subscription). The preview endpoint can resolve Deezer-only podcasts by looking up the feed URL via iTunes name match.

### Fixed

- **iOS earbud disconnect routing audio to the phone speaker**: The 1-second auto-resume in the audio-controller pause handler (added in v1.7.7) could not distinguish a system pause worth resuming (notification) from one that is not (audio route change when earbuds unplug or Bluetooth disconnects) -- iOS fires an identical pause event for both. When the timer fired `play()` after a route change, iOS routed audio to the loudspeaker, startling the user mid-listen. The original Control Center pause-then-play bug that the auto-resume targeted remained reproducible, so the timer was providing no benefit while causing this regression. Removed the timer and all interruption-flag state; the Media Session play action handler in `useMediaSession` already covers the Control Center path with a `reloadAndPlay` fallback gated on a user gesture, which is the only safe way to resume on iOS. Network retry, stall watchdog, `AbortError` -> reload, `NotAllowedError` -> needs-resume prompt, and visibility/pageshow foreground resume are all preserved.
- **Vibe galaxy showing a black screen on load**: A single `kima_galaxy_camera` `sessionStorage` key was shared across the 2D (orthographic) and 3D (perspective) viewing modes. Restoring a 3D flight position + `zoom = 1` (the `PerspectiveCamera` default) into the `OrthographicCamera` on the next mount placed the ortho view far from the points with no zoom, producing a black screen. Each mode now has its own storage key and only restores state captured in that same mode. The legacy single-key entry is removed on mount so any user stuck in the bad state unsticks automatically without needing a cache clear.
- **Podcast previews when iTunes resolves via Deezer**: The preview handler now accepts Deezer-only results and resolves their feed URL through an iTunes name lookup, so subscriptions still work when the primary source was Deezer.

### Changed

- **Removed the PodcastIndex scaffold**: The PodcastIndex service was referencing `SystemSettings` columns that do not exist in the current Prisma schema -- it would have thrown on first call. No production caller invoked it except the now-removed reset hook in `systemSettings`. Dropped the service, its only cache-reset call site, and the `podcast-index-api` dependency (last published 2021).

## [1.7.11] - 2026-04-08

### Fixed

- **Docker build failure on linux/arm64 (v1.7.10 hotfix)**: The torch/torchaudio/torchvision pins added in v1.7.10 (PR #178) used the `+cpu` local version suffix, which exists on the pytorch CPU index for amd64 but not for arm64 at torch < 2.6.0. The arm64 build step 7/41 failed with `ERROR: Could not find a version that satisfies the requirement torch==2.5.1+cpu`. Dropped the `+cpu` suffix -- PEP 440 matches versions without a local tag against any local variant, so the same pin resolves to `2.5.1+cpu` on amd64 and `2.5.1` on arm64.
- **CLAP model not loading (#165, properly this time)**: The v1.7.6 fix closed this issue but was actually dead code -- it edited `services/audio-analyzer-clap/requirements.txt`, but the main Dockerfile only copies `analyzer.py` from that directory and never installs from requirements.txt. CLAP was broken in every release from when the feature shipped until v1.7.10's pins landed (which would have fixed it if the arm64 build had not failed). Root cause: unpinned `torch torchaudio torchvision` let pip's resolver install mismatched versions (torch 2.5.1+cpu paired with torchaudio 2.11.0+cpu -- ABI-incompatible), and unpinned scipy/pandas were installed at latest versions needing numpy>=1.26, which tensorflow-cpu 2.13 then downgraded to 1.24.3, breaking scipy's `from numpy.exceptions import AxisError`. Fixed by the torch+cpu suffix correction above plus PR #178's (now-effective) numpy/scipy/pandas pins. Verified by reproducing the full CLAP + transformers + laion_clap + tensorflow + essentia import chain in the published v1.7.9 image and confirming the fix resolves all errors.

## [1.7.10] - 2026-04-07

### Added

- **Disc numbers and subtitles for multi-disc albums (#157, #170)**: The scanner now reads `disk.no` and `discsubtitle` tags from file metadata. Album views group tracks by disc with a header when multiple discs are present, and show compact `1-05` / `2-08` track labels for multi-disc releases. Single-disc albums are unchanged. Subsonic clients receive the `discNumber` attribute on songs and tracks are ordered by `[disc, trackNo]` across every code path (library, offline, share, and all Subsonic endpoints). A new additive migration adds two nullable columns (`Track.discNumber`, `Track.discSubtitle`) -- no rescan is required, but rescanning a library picks up the new fields. Thanks @loskutov.

### Fixed

- **Deezer preview CORS/ORB in hardened browsers (#173, #178)**: Previews were failing in LibreWolf, hardened Firefox, and Brave because Deezer's CDN doesn't send cross-origin headers and strict browsers block the direct `<audio>` load via Opaque Response Blocking. Previews now route through new backend proxy endpoints (`/api/artists/preview/.../stream` and `/api/playlists/.../preview/stream`) so audio loads same-origin with proper `Cache-Control: no-store`, 10s upstream timeout, and upstream-stream cleanup on client disconnect. The cached 24h preview URL lookup is bypassed for streaming (using a new `getFreshTrackPreview()` helper) so the Akamai token expiry that caused #172 no longer bites playback. The ownership check on pending-track preview uses a single generic "not found" message for both missing and wrong-playlist cases to avoid leaking existence of other users' track IDs. Thanks @cachamber.
- **Artist sorting ignores "The" and is now case-insensitive (#174, #175)**: Library artist sort used raw SQL ordering with no normalization, so "alt-J" sorted to the end and "The Beatles" sorted under T. Both backend (`backend/src/routes/library/artists.ts` via parameterized `Prisma.sql`) and frontend (`frontend/app/collection/page.tsx`) now strip a leading "The " (case-insensitive) and compare case-insensitively, with a stable ID tiebreaker. Server-side ordering matches the UI and is applied before pagination. Thanks @cachamber.
- **Album track order regression for NULL disc numbers**: The new `orderBy [discNumber asc, trackNo asc]` in #170 relied on Prisma's default sort behavior, which in Postgres puts NULLs LAST. On upgrade-without-rescan, all tracks have `discNumber = NULL`, which stayed correct; but for partially-rescanned libraries where some tracks gained a disc number and others did not, NULL-disc tracks would end up dumped at the end of the album instead of interleaved in track order. All six orderBy call sites (library/albums, offline, share, and three in subsonic/library) now use `{ sort: "asc", nulls: "first" }` to preserve pre-migration order.
- **Finamp removed from README client list (#167)**: Finamp is a Jellyfin-only client and does not support the Subsonic/OpenSubsonic API. The README's two mentions of it were incorrect. Thanks @Chaphasilor.

### Changed

- **Docker build: pin CLAP/PyTorch stack to known-compatible versions (#178)**: Docker image now pins `torch==2.5.1+cpu`, `torchaudio==2.5.1+cpu`, `torchvision==0.20.1+cpu`, `numpy==1.24.4`, `scipy==1.10.1`, `pandas==2.0.3` and adds a build-time sanity check that imports `torch`, `torchaudio`, `numpy`, `scipy`, `pandas`, `laion_clap`, and `transformers.BertModel`. Prevents silent ML dependency resolution drift between builds. Thanks @cachamber.
- **Security audit cleanup**: Removed ~553 lines of stale/vulnerable transitive dependencies from `backend/package-lock.json` and `frontend/package-lock.json` (4 high/1 critical backend, 3 high frontend). Lockfile-only changes, no package.json dependency bumps.
- **Preview stream cleanup**: Both Deezer preview proxy endpoints now destroy the upstream axios stream on client disconnect (`res.on("close", ...)`), matching the existing audiobook stream pattern.

## [1.7.9] - 2026-04-06

### Fixed

- **Multi-track audiobooks auto-complete after first file**: Audiobooks stored as multiple audio files (e.g., one MP3 per CD/chapter) were being marked `isFinished=true` and stopping playback as soon as the first file ended -- typically within a few minutes -- with no way to resume. Root cause: `streamAudiobook()` hardcoded `tracks[0]`, and the frontend's `handleEnded` handler treated any file end as the entire book finishing. Fix: backend now accepts a `trackIndex` query parameter and exposes the full `tracks[]` array (with `startOffset` and `duration`) in the audiobook detail response; frontend player tracks the active file, advances to the next track on `ended`, handles cross-track seeks, and applies a `trackOffset` so all displayed/saved positions reflect total-book time. Single-file audiobooks are unaffected.

## [1.7.8] - 2026-03-31

### Fixed

- **iOS PWA background audio: Control Center pause/resume produces no sound (WebKit #261858)**: Standalone PWAs on iOS use WKWebView, which suspends the audio session when backgrounded and cannot reactivate it from Control Center — `play()` resolves but produces no sound. Confirmed via on-device debugging with ios-webkit-debug-proxy. Fix: iOS "Add to Home Screen" now creates a Safari bookmark (display: browser) instead of a standalone WKWebView app, giving full audio session support. Desktop and Android retain the standalone PWA experience. Dynamic manifest route serves platform-appropriate display mode based on User-Agent.

## [1.7.7] - 2026-03-31

### Fixed

- **iOS audio not resuming after notification or Control Center pause**: On iPhone, audio would stop when a notification came in or when paused from Control Center, and tapping play showed "playing" but produced no sound. Root cause: the foreground recovery handler checked `isPlaying()` (always false after iOS interrupts audio) instead of tracking whether playback was interrupted by the system. Added three-layer recovery: (1) 1-second auto-resume timer for brief notification interruptions, (2) robust Media Session play handler that reloads the audio source on failure, (3) foreground recovery that detects system-interrupted state and resumes when app returns to focus. Also handles `AbortError` (iOS audio session invalidated) by reloading the source, and `NotAllowedError` by prompting the user to tap play.

## [1.7.6] - 2026-03-30

### Fixed

- SSRF blocking admin-configured integration URLs, CLAP numpy version floor (#165, #166)

## [1.7.5] - 2026-03-29

### Fixed

- Onboarding validation rejects disabled integrations, hide audiobooks when disabled (#162)

## [1.7.4] - 2026-03-21

### Fixed

- **Search returns no results for common words ("the", "a", etc.)**: PostgreSQL FTS drops English stop words, so `to_tsquery('english', 'the:*')` silently returns zero rows without raising an error -- meaning the ILIKE fallback never triggered. All three search paths (artists, albums, tracks) now fall through to ILIKE when FTS returns an empty result set.
- **`/health` endpoint returns no diagnostic detail**: Both `/health` and `/api/health` previously returned only `{"status":"ok"}` regardless of dependency state. They now ping PostgreSQL and Redis, return `uptime`, `version`, `db`, and `redis` fields, and respond with HTTP 503 when either dependency is unavailable.

### Changed

- **TypeScript strict mode enabled (frontend)**: `"strict": true` in `frontend/tsconfig.json`. Fixed 31 implicit-any and strictNullChecks errors across album/artist/podcast pages, MetadataEditor, AlbumHero, ArtistHero, ArtistActionBar, AvailableAlbums, useDiscoverData, LibraryAlbumsGrid, LibraryTracksList, UnifiedSongsList, CacheSection, useQueries, useTVNavigation.
- **Redis client consolidation**: Removed `redis` (node-redis v4) dependency entirely. All ~30 backend files now use `ioredis` exclusively. Eliminated the dual-client footgun. Pub/sub in `textEmbeddingBridge` rewritten to ioredis event-based API.
- **routes/library.ts split**: 4364-line god-file split into `routes/library/` sub-routers: `artists`, `albums`, `tracks`, `streaming`, `coverArt`, `scan`, `backfill`. Each file has a single clear responsibility. `library.ts` is now a 10-line re-export barrel.
- **services/programmaticPlaylists.ts split**: 3842-line god-file split into `services/mixes/` sub-modules: `genreMixes`, `moodMixes`, `timeMixes`, `discoveryMixes`, `helpers`, `index`. `programmaticPlaylists.ts` is now a 7-line re-export barrel.
- **Startup task consolidation**: Three concurrent IIFE startup tasks (audiobook sync, artist counts backfill, image backfill) consolidated into a sequential `runStartupTasks()` function to avoid overwhelming DB connections at startup.
- **Dead code removal**: Removed unused `ffmpeg-static` dependency (not imported anywhere); added `prebuild` script to clean `dist/` before each build.

### Fixed (internal)

- **enrichmentStateMachine tests**: Updated mock for `enrichmentStateService` to include `publishToChannel` method. Tests for Python analyzer C2 bridge now correctly assert against `publishToChannel` instead of raw Redis `publish` (which was never called after the ioredis consolidation refactored the channel through the service layer).

### Tests

- **Tier 1 backend test coverage added**: New test suites for `services/search.ts` (22 tests -- `queryToTsquery` logic, special char handling, search service), `routes/share.ts` (17 tests -- share token lifecycle, play counting, unauthenticated access), `routes/webhooks.ts` (14 tests -- Lidarr webhook events, secret validation, error handling), `services/musicScanner.ts` (49 tests -- pure parsing helpers, path normalization, metadata extraction), `routes/library/albums.ts` (17 tests -- pagination, filtering, delete). Total test count: 307 (up from 173).

## [1.7.3] - 2026-03-20

### Fixed

- **Cover art 404s after volume wipe or permission change (#149)**: Artist enrichment and album cover fetch now check if native cover files actually exist on disk before preserving stale DB paths. Added `nativeFileExists()` utility, `repairBrokenCovers()` service, and `POST /enrichment/repair-covers` endpoint to scan and clear broken cover paths for re-fetch.
- **ARM64 Docker builds missing core Python dependencies (#1)**: `tensorflow-cpu` has no Linux ARM64 wheels, and all pip installs were chained -- so tensorflow failure prevented redis, bullmq, and other core deps from installing. Split into three layers: core deps (always succeed), ML deps (torch/CLAP -- works on ARM64), and tensorflow/essentia (gracefully degrades on ARM64 with log message).
- **Misleading "Remove docker-compose.override.yml" message on non-Docker installs (#147)**: Replaced Docker-specific text with generic "Service not detected" message for Audio Analysis and Vibe Similarity on Proxmox LXC and bare metal installs.
- **Unused `artistHeroUrl` parameter in enrichAlbumCovers**: Cleaned up dead parameter that was passed but never used.

## [1.7.2] - 2026-03-18

### Fixed

- **Multi-container docker-compose: fresh install shows login instead of setup wizard (#158)**: Next.js rewrites were compiled at build time with `127.0.0.1:3006` baked in because `NEXT_PUBLIC_BACKEND_URL` was never passed as a build arg. In multi-container mode the frontend container can't reach `127.0.0.1:3006` (that's the backend container). Fix: added `NEXT_PUBLIC_BACKEND_URL` as a Dockerfile build arg, defaulting to `http://backend:3006` in docker-compose.yml. The reporter's CORS issue was a secondary symptom -- once the proxy works, all requests are same-origin.
- **Audiobookshelf sync silently skips books**: Books with no title returned early without throwing, but `syncAll` counted them as synced. Now `syncAudiobook` returns a boolean; skipped books increment `result.skipped` instead of `result.synced`.
- **Audiobookshelf sync notification hides failures**: The "Synced N audiobooks" notification now includes failed/skipped counts when non-zero.
- **Audiobookshelf cover download can hang indefinitely**: `downloadCover()` had no fetch timeout. Added `AbortSignal.timeout(10_000)` to prevent a single slow cover from stalling the entire sync.
- **Audiobookshelf book size includes non-audio files**: Changed `book.size` to `book.media?.size` for audio-only size.

### Added

- **Sync button on audiobooks page**: Users can now sync audiobooks directly from the audiobooks page without going through settings or triggering a full enrichment cycle. Shows synced/failed/skipped counts in a toast and refreshes the grid automatically.

## [1.7.1] - 2026-03-17

### Fixed

- **Playlist track count not updating live**: Adding a track to a playlist from the album page or library (collection) no longer requires a page refresh. The React Query cache is now invalidated at all three `addTrackToPlaylist` call sites (`album/[id]/page.tsx`, `useLibraryActions`, `useAddToPlaylistMutation`). Closes #157.
- **Settings: stale restart-required modal removed**: The "Restart Required" modal was a remnant of an old architecture -- services reinitialize live when settings are saved. The modal and all supporting state (`changedServices`, `originalSettings`) have been removed. Closes #158.
- **YouTube / YouTube Music playlist import broken**: `/api/browse/playlists/parse` now handles `youtube.com` and `music.youtube.com` URLs in addition to the short `youtu.be` form. Closes #155.
- **Lidarr MBID mismatch (album MBID sent to artist endpoint)**: `verifyArtistName` was incorrectly receiving the album MBID from Lidarr search results and passing it to the MusicBrainz `/artist/{id}` endpoint, causing 404s on every verification. Closes #156.
- **Hardcoded port-3030 in API base URL detection**: `getApiBaseUrl` no longer hard-codes port 3030 as the "frontend" port. It now returns a relative URL by default, making Kima work behind any reverse proxy or non-standard port mapping. Closes #154.

### Changed

- Dead code removed: unused `setIsBulkAdd` / `setIsAddingToPlaylist` state on album page; unused `useSearchParams()` call in settings page.

## [1.7.0] - 2026-03-16

### Added

- **Vibe 3D galaxy view**: New immersive "galaxy" toggle on the Vibe page renders your library as a navigable 3D star field using React Three Fiber + Three.js. Tracks are positioned by their vibe embeddings, lit by a dynamic space grid with depth lines, and colored by mood. Double-click any point to play. Camera uses map controls with smooth zoom and pan. Rendered in a dedicated `GravityGridScene` with cluster label billboards, optimized point instancing, and post-processing disabled for GPU performance.
- **Vibe map pre-compute and KNN acceleration**: Map data is now pre-computed on the backend at enrichment completion rather than on first page load. KNN graph is built incrementally (100-at-a-time) against a pre-sorted index, cutting cold-start time from seconds to milliseconds on large libraries.
- **GitHub Actions CI pipeline**: Full multi-stage CI across all PRs and pushes to main. Stages: lint + typecheck (frontend + backend), unit tests (Jest), security scan (CodeQL + secrets), E2E predeploy tests (Playwright against a real Docker build), nightly build + push to Docker Hub and GHCR.
- **E2E enrichment cycle spec**: Playwright test that wipes all enrichment data, triggers a full re-enrich, polls until completion, then asserts track success rate >= 80%, vibe map populated, vibe search returning results, and failure rate < 20%. Skips gracefully when the library has fewer than 10 tracks (CI containers). Companion shell script (`scripts/run-enrichment-memory-test.sh`) captures host SUnreclaim and container RSS before/after and fails the run if slab growth exceeds 1 GB.
- **E2E vibe spec**: Playwright test covering vibe map load, track selection, song path generation, vibe search, alchemy (track blending), and similar-tracks suggestions.
- **PWA offline fallback**: Service worker now serves a cached offline page when navigation requests fail. Cached on install alongside the app shell.
- **PWA update banner**: App detects when a new service worker is waiting and shows a non-blocking "Update available" banner. Clicking it activates the new worker and reloads.
- **Web app manifest fixes**: `display_override` with `window-controls-overlay` for desktop PWA title bar space. Corrected `scope`, `start_url`, and `id` fields. Added `edge_side_panel` and screenshot metadata.

### Fixed

- **Enrichment: audio counter stale at completion**: `audio.completed` in the Redis state snapshot was frozen at the value from the last `audioQueued > 0` cycle. Once all tracks were queued, the update block was skipped while Essentia continued processing in the background, leaving the counter stuck (e.g. 171/232). The counter is now flushed from the live DB count at the `isFullyComplete` transition before going idle.
- **Security: double authentication in system settings**: `requireAdmin` already enforces authentication, so the redundant `requireAuth` call before it was removed.
- **Security: OOM from Next.js VMA accumulation**: The App Router's map-style routes allocate ~15 TB of virtual memory, causing `anon_vma_chain` slab exhaustion on the host kernel. Mitigations: Docker memory cap (`mem_limit: 6g`, `memswap_limit: 8g`) in both compose files; Node 22 in the Dockerfile (V8 improvements reduce anonymous VMAs); `MALLOC_ARENA_MAX=1` for the frontend process (fewer glibc arenas); `NODE_OPTIONS=--max-old-space-size=512` for the frontend (bounds heap to reduce GC-driven VMAs).
- **Security: DoS vectors patched**: Unbounded enrichment queue, unguarded bulk endpoints, and routes missing rate limits addressed in the production hardening pass.
- **Security: SSRF vector in webhook callback validation**: Callback URLs are now validated against an allowlist of configured hosts before being followed.
- **Vibe map accuracy**: SLERP interpolation corrected, similarity formula made consistent between search and map. Distinct mood colors assigned per cluster. ARIA labels added to interactive elements.
- **Vibe map timer leak**: `setInterval` polling the map data endpoint was not cleared on unmount. Replaced with React Query cache with explicit `staleTime`.
- **Vibe request ref cleanup**: `vibeRequestRef` was not cleaned up on component unmount, causing stale abort signals on re-mount.
- **Mobile: full-height vibe page rendering**: CSS height chain corrected from `html`/`body` through layout to vibe page so the map fills the viewport without overflow or clipping on mobile.
- **Subsonic: `.view` suffix normalization**: Requests from clients that append `.view` to endpoint names (e.g. `getCoverArt.view`) are now normalized before routing. Expanded OpenSubsonic endpoint compatibility.
- **Service worker: stale styles after rebuild**: SW was caching HTML and CSS documents, causing users to see outdated styles until manual cache clear. HTML and CSS are now excluded from the SW cache entirely.
- **dead `sourceTrack` variable**: Removed dead variable from vibe request path.
- **Abort signal not wired to vibe fetch**: Cancelling a vibe search now properly aborts the in-flight fetch.

### Changed

- **vibe-test prototype page removed**: The `/vibe-test` dev sandbox page and its associated R3F prototype components (`VibeUniverse`, `TrackCloud`, `TrackTooltip`, `universeUtils`) have been removed. The production galaxy view lives in `GravityGridScene`.
- **NowPlayingTab simplified**: Removed legacy MusicCNN sections from the vibe sidebar -- radar chart (recharts), mood spectrum bars, audio features grid (BPM/key/energy/danceability/valence/arousal), and match score badge. These all showed "--" because `audioFeatures` is no longer populated since the vibe system moved to CLAP. The tab now shows album art and track info only.
- **README**: Vibe section rewritten with Map, Galaxy, Drift, and Blend subsections and fresh screenshots. All 19 screenshots retaken at 1440x900 desktop / 390x844 mobile with correct logo rendering.

### Removed

- `recharts` dependency (zero usages after NowPlayingTab cleanup).
- Dead dev artifacts: `backend/test_dedup_manual.ts`, `backend/src/scripts/testDataCleanup.ts`.

## [1.6.4] - 2026-03-12

Fixes #152. Addresses #145.

### Fixed

- **Version display (#152)**: Frontend and backend package.json were not bumped for 1.6.3. Both now read from package.json dynamically
- **Long track playback stalling (#145)**: Added playback watchdog that monitors currentTime progress every 1s. If no advancement for 3s while playing, automatically reloads the stream at the saved position and resumes playback. Supplementary stalled event listener with 10s grace timer as fallback recovery path. Recovery limited to 3 attempts before surfacing an error
- **Page refresh kills playback (#145)**: After a page refresh, pressing play now reloads the stream for the restored track/audiobook/podcast instead of doing nothing. Audiobook and podcast progress is seeked to saved position
- **Network retry improvements**: Exponential backoff (1s/2s/4s) replaces linear (2s/4s), max retries bumped from 2 to 3. Network retries and stall recoveries now auto-resume playback instead of requiring manual "Tap play to resume"
- **Stream cache validation**: Added ETag and Last-Modified headers to audio streaming responses, enabling browser If-Range optimization for efficient reconnection after stalls

### Changed

- **Centralized User-Agent version**: All backend HTTP clients now use a shared USER_AGENT constant from config.ts (derived from package.json) instead of hardcoded version strings scattered across 12 files

## [1.6.2] - 2026-03-05

Closes #32. Partially addresses #25, #90, #124, #139.

### Added

- **Skip MusicBrainz when Lidarr disabled (#90, #124)**: Playlist imports no longer call MusicBrainz for MBID resolution when Lidarr is not configured. Soulseek searches by artist+album+track text and never uses MBIDs, so MB API calls were pure waste for Soulseek-only users. A 170-song import that took ~15 minutes now generates its preview in seconds. Albums without MBIDs route directly to Soulseek instead of being blocked or misrouted to track-based acquisition.
- **Import cancellation with AbortSignal**: Cancelling a playlist import now immediately aborts all in-flight and queued Soulseek searches and downloads. Previously, `cancelJob()` only marked DB records as failed while rate-limiter-queued searches continued executing for minutes. AbortSignal threads from `cancelJob()` through the PQueue album pipeline, acquisition service, rate limiter, search strategies, and download retry loop.
- **Background playlist imports**: Importing a playlist URL no longer navigates to a full-page progress screen. Imports fire in the background with a toast notification, and the user stays on their current page. Completion, failure, and cancellation show toast notifications via SSE events.
- **Import URL dedup**: Submitting the same playlist URL while an import is already active returns the existing job instead of creating a duplicate. URLs are normalized (host + pathname, trailing slashes stripped) for reliable matching.
- **Imports management tab**: New "Imports" tab in the Activity Panel shows all active and past imports with real-time progress bars, status badges, cancel buttons, and links to created playlists.
- **Import page reconnect**: Refreshing `/import/playlist` while an import is running reconnects to the active job's progress instead of showing a blank form.
- **Early playlist name resolution**: Quick imports now fetch the real playlist name from Spotify/Deezer before enqueueing, so the Imports tab shows the actual name immediately instead of a generic placeholder.

- **Playlist action hub**: Create, Import URL, Import File (M3U), and Browse buttons directly on the playlists page. No more navigating through Browse to import.
- **Sidebar create playlist**: The "+" button in the sidebar now opens an inline create dialog instead of navigating away.
- **M3U playlist import**: Upload `.m3u` / `.m3u8` playlist files to create playlists by matching entries against your library. 4-tier matching: file path, filename, exact metadata, fuzzy metadata (fuzzball).
- **Multi-playlist add**: The "Add to Playlist" picker in the full player now supports selecting multiple playlists at once with checkboxes and a confirm button. Existing single-select callers are unchanged.
- **Playlist visibility toggle**: Globe/Lock button on the playlist detail page lets owners toggle public/private visibility. Previously required database editing for imported playlists.
- **BullMQ import queue**: Playlist imports (Spotify, Deezer, M3U) now run via a dedicated `playlist-import` BullMQ queue instead of fire-and-forget async. Provides crash recovery, visibility in Bull Board admin panel, and proper queue semantics.
- **Podcast refresh buttons**: RefreshCw button on podcast detail page checks for new episodes. "Refresh All" button on main podcasts page queues refresh for all subscriptions via BullMQ.
- **Custom RSS feed subscription**: "Add RSS Feed" button on the main podcasts page lets users subscribe to any podcast by pasting a direct RSS feed URL, without needing to find it on Apple Podcasts.
- **Conditional GET for feed refresh**: Podcast feed fetches now send `If-Modified-Since` and `ETag` headers, receiving 304 Not Modified when feeds haven't changed. Reduces bandwidth and server load for hourly auto-refresh.

### Changed

- **Route rename**: `/library` is now `/collection` (redirects preserved). `/import/spotify` is now `/import/playlist` (redirects preserved with query params).
- **Onboarding simplified to 2 steps**: Removed the informational step 3 (enrichment/analysis features). Onboarding is now Account + Integrations, with "Complete Setup" finishing directly from step 2.
- **Smoother sync progress bar**: SSE events now emit every 1% instead of 2%, and polling fallback tightened from 2s to 500ms. Progress bar reflects real scan data at higher resolution.
- **Import cancel cleanup**: Cancelling an import now fully removes all DB records, Redis cache entries, and BullMQ jobs. Failed imports with zero matched tracks also clean up automatically. Partial failures preserve matched tracks.

### Fixed

- **Security: hardcoded Last.fm API key removed**: Default fallback API key removed from source code. `LASTFM_API_KEY` environment variable is now required for Last.fm enrichment.

### Removed

- Dead code cleanup: removed 3 unused service files (`openai.ts`, `fileValidator.ts`, `Skeleton.tsx`), 16 unused exports across utils/middleware/workers, and debug console.logs from Soulseek search hook.

- **Spotify 100-track pagination**: Anonymous Spotify tokens cap `tracks.total` at 100, preventing pagination from triggering. Now speculatively fetches additional pages when a full page of results is received, bypassing the cap for playlists of any size.
- **Playlist partial update schema**: `PUT /playlists/:id` previously required `name` in every request body (using create schema). Now uses a dedicated update schema where both `name` and `isPublic` are optional, supporting partial updates without resetting unrelated fields.
- **Artist MBID race condition**: Concurrent enrichment workers could both check that an MBID was free, then both try to claim it, crashing the second worker with a unique constraint violation. All four MBID write sites now catch Prisma `P2002` errors and gracefully skip the MBID update while preserving other enrichment data.
- **Double import on page refresh**: Refreshing `/import/playlist` while an import was running fired a second import for the same URL. Removed auto-start behavior; the page now checks for active imports and reconnects to them.

## [1.6.1] - 2026-03-03

Closes #121, #125, #136, #138. Partially addresses #139, #25, #108, #30.

### Added

- **Share links**: Generate shareable URLs for playlists, tracks, and albums. Public playback page with built-in audio player, no account required. Token-based access with optional expiry and play count limits. Share popover in playlist page with copy-to-clipboard and revoke.
- **Playlist inline rename**: Click playlist title to edit in place. Enter to save, Escape to cancel, click-away to save. Input stays open on save failure for retry.
- **Player queue and add-to-playlist buttons**: Queue navigation button and add-current-track-to-playlist button in the full player bar.
- **Local artist images**: Library scanner discovers `artist.jpg`/`folder.jpg`/`.png`/`.webp` in music directories and copies them to the image cache. Enrichment preserves local images over external URLs.
- **Playback queue expanded to 2000 items**: Queue storage increased from 100 to 2000 tracks (frontend and backend).
- **GHCR publishing**: Docker images now published to GitHub Container Registry alongside Docker Hub on tagged releases. Credit to @SupremeMortal (#48).
- **#134 Lidarr batch album fetching**: Large Lidarr libraries no longer crash with V8 string overflow -- albums are fetched in paginated batches. Credit to @cachamber.
- **#132 Preview volume sync**: Preview audio volume now syncs with the global player volume. Credit to @cachamber.
- **Safari audio session hint**: Explicitly sets `navigator.audioSession.type = "playback"` on Safari 16.4+ to ensure the correct AVAudioSession category before first playback.

### Fixed

- **Security: path traversal in cover art serving**: `getLocalImagePath` and `getResizedImagePath` lacked path containment checks. Added `path.resolve` + `startsWith` guards matching the existing `validateCoverPath` pattern. Removed dead `localImageExists` function.
- **Security: share stream missing error handlers**: Raw `createReadStream.pipe(res)` replaced with `streamFileWithRangeSupport` utility for proper stream error handling and file descriptor cleanup on client disconnect.
- **Security: global JSON body limit too broad**: 5mb limit applied to all routes. Replaced with conditional middleware -- 5mb for playback state only, 1mb for everything else.
- **Enrichment: manual enrich overwrites local artist images**: `applyArtistEnrichment` unconditionally replaced `heroUrl` with external URLs. Added DB re-read + native path guard matching the background worker.
- **Enrichment: stale heroUrl reference in download fallback**: Removed misleading `artist.heroUrl` check on stale function parameter. The downstream DB re-read handles native path preservation.
- **Scanner: wrong artist image in deep directory structures**: Directory iteration went shallow-to-deep, matching genre-level `folder.jpg` before artist-level. Reversed to deep-to-shallow.
- **UI: playlist rename and add-to-playlist fail silently**: Added try/catch with toast errors. Rename input stays open on failure for retry.
- **Mobile: double-tap to play tracks not working**: `onDoubleClick` on track rows does not fire on touch devices. Added `touch-action: manipulation` and custom double-tap detection via `onTouchEnd` with 300ms window across all 7 track list components. Desktop double-click preserved.
- **Mobile lyrics: text clipped by album art container**: Lyrics crawl rendered above album art but was clipped by the parent's `overflow-hidden`. Replaced with a full lyrics view that swaps out the album art when active. Synced lyrics auto-scroll to the active line; plain lyrics are freely scrollable.
- **Enrichment: audio analysis and vibe embeddings running simultaneously**: Both ML models (Essentia + CLAP) competed for CPU/GPU, causing UI flickering. Vibe phase now defers until audio analysis is fully idle. Removed per-track vibe job queuing from the audio completion subscriber -- `executeVibePhase` sweep is now the sole queuing path.
- **UI: activity panel reopens after closing**: `useEffect` dependency on the full `activityPanel` object caused event listener teardown/re-register on every open/close. Destructured to stable `useCallback` refs.
- **UI: silent failures on playlist operations**: `handleRemoveTrack`, `handleToggleHide`, `handleRemovePendingTrack`, and `handleDeletePlaylist` caught errors with only `console.error`. Added `toast.error` to all four.
- **Player: dead `handleSeek` wrappers**: Removed pass-through wrappers in FullPlayer, OverlayPlayer, and MiniPlayer. `seek` passed directly to `SeekSlider`.
- **Artist page popular tracks**: Improved title matching with three-tier fallback (exact, normalized, aggressively stripped) so remaster/deluxe variants match correctly as owned. Unowned tracks now show artist hero image instead of gray placeholder.
- **Card hover overlay regression**: Dark gradient overlays caused blackout effect on album art hover. Made overlay conditional on playable cards, softened opacity on grid cards.
- **Album navigation delay**: First click to album pages felt unresponsive due to `prefetch={false}` on all card Links. Enabled Next.js prefetching for instant navigation.
- **GHCR image name casing**: `github.repository_owner` preserves uppercase but GHCR requires all-lowercase. Compute image name at runtime with bash lowercase conversion.
- **#128 Subsonic rate limit too low for Symfonium sync**: Large libraries (2000+ songs) hit the 300 req/min rate limit during Symfonium sync. Bumped to 1500 req/min -- self-hosted service behind auth, no brute-force risk.
- **Mobile: lock screen always shows "playing" / steals Bluetooth/CarPlay**: Removed the silence keepalive system that looped near-silent audio to maintain the OS audio session while paused.
- **Mobile: resumeWithGesture shows "playing" when blocked by OS**: Now awaits confirmation and reverts on failure.
- **Audiobook progress overwritten on track end**: Completion flag was immediately overwritten by the pause-triggered progress save. Fixed ordering.
- **Duplicate "play" event firing**: Now emits only on `playing` (when audio is actually producing sound).
- **MediaSession metadata unnecessary re-renders**: Removed `isPlaying` from metadata effect deps.
- **Mobile: lock screen stuck on "playing" after errors**: Added `error` event to MediaSession playbackState listeners.
- **Mobile: audio stops silently in background**: Network retry now emits proper error for UI recovery.
- **Mobile: foreground recovery too narrow**: Clears error on foreground return.
- **Podcast progress bar reverts on pause**: Now updates React state after API save.
- **Mobile: permanent pause after phone call/Siri**: Tracks pre-interruption state and attempts auto-resume.
- **Enrichment: `isPaused` permanently stuck after Stop**: Moved `isStopping` handler to top of cycle.
- **Enrichment: vibe re-run doesn't restart cycle**: Now calls `triggerEnrichmentNow()` and cleans completed BullMQ jobs.
- **Enrichment: BullMQ jobId dedup silently drops re-queued vibe tracks**: Added `vibeQueue.clean(0, 0, 'completed')` before `addBulk()`.
- **Enrichment: stale failure records inflate "View Failures" count**: CLAP analyzer resolves failures on success.

### Removed

- **Swagger API documentation**: Removed `swagger-jsdoc`, `swagger-ui-express`, and all 16 `@openapi` annotations. 30 packages eliminated.
- **Debug logging**: Removed 20 debug `console.log`/`console.warn` statements.
- **Unused dependencies**: Removed `react-virtuoso`, `silence-keepalive.ts`, dead `pauseRef`.

### Changed

- **Audio state context cleanup**: Removed unused exports `isRepeat`, `lastServerSync`, `setLastServerSync`, `isHydrated` from context type and provider value.

- **Frontend query keys standardized**: Raw `["playlist", id]` string arrays replaced with centralized `queryKeys` helpers across the playlist page.
- **Share API `entityType` typed**: Parameter typed as `"playlist" | "track" | "album"` union instead of `string`.
- **Playlist mutations use React Query**: Track removal and playlist deletion now use mutation hooks with automatic cache invalidation instead of direct API calls.
- **AuthenticatedLayout**: Public path matching changed from exact match to prefix match for `/share/*` routes.
- **Playlist import performance**: Parallelized MusicBrainz lookups via Promise.all. Batch-loaded all library tracks -- reduced ~3000 per-track DB queries to 2 batch queries.
- **Dependencies**: Updated safe patches -- @bull-board 6.20.3, axios 1.13.6, bullmq 5.70.1, ioredis 5.10.0, fast-xml-parser 5.4.1 (stack overflow CVE fix), tailwindcss 4.2.1, framer-motion 12.34.3, tailwind-merge 3.5.0. Fixed npm audit vulnerabilities.

## [1.6.0] - 2026-03-02

### Fixed

- **Enrichment: failure count inflation**: Python audio analyzer recorded EnrichmentFailure on every attempt, not just after max retries. Removed Python writer; Node.js audioAnalysisCleanup is now the sole writer. Added success resolution in `_save_results()` for immediate cleanup instead of hourly sweep lag.
- **Enrichment: isPaused permanently stuck after Stop**: Stop control message set `isPaused=true` which was never cleared because `shouldHaltCycle()` was unreachable from the early return. Moved `isStopping` handler to top of `runEnrichmentCycle()`. Added `userStopped` flag to prevent auto-restart via timer while allowing explicit re-run/enrich actions.
- **Enrichment: Stop doesn't reach Python analyzer**: `enrichmentState.stop()` only published to `enrichment:control`. Now also publishes `pause` to `audio:analysis:control` (not `stop`, which would exit the process). Resume publishes `resume` to both channels. All re-run functions resume the Python analyzer via `clearPauseState()`.
- **Enrichment: state sync stopping deadlock**: If `enrichment:control` message was lost but state service showed `stopping`, the sync set `isPaused=true` with no `isStopping` to clear it. State sync now handles `stopping` directly by transitioning to idle.
- **Enrichment: reverse sync for missed resume**: If local `isPaused` was stale but state service showed `running`, the cycle stayed paused. Added reverse sync to detect and clear the mismatch.
- **Enrichment: crash recovery gaps**: Startup now resets artists stuck in `enriching` status and tracks with `_queued` sentinel in `lastfmTags`, in addition to existing audio/vibe processing resets.
- **Import: duplicate playlists on large imports**: `checkImportCompletion()`, `buildPlaylistAfterScan()`, and `buildPlaylist()` lacked idempotency guards. Late download callbacks and queueCleaner re-queued scans that each created a new playlist. Added status guards at all three layers.
- **Import: processImport overwrites cancel**: Setting `status="downloading"` without checking if already cancelled. Added cancel guard.
- **Enrichment failures: TOCTOU race in recordFailure**: Find-then-create pattern replaced with atomic `prisma.enrichmentFailure.upsert()`. Also resets `resolved=false` on re-failure (previously hidden from UI).
- **Enrichment failures: Python/Node.js Track status race**: Added `WHERE analysisStatus='processing'` optimistic lock to `_save_results()` and `_save_failed()`. Prevents stale writes when cleanup resets a track near the 15-minute threshold.
- **Discovery: duplicate Discover Weekly jobs**: `discoverQueue.add()` now uses deterministic `jobId` based on userId + week, preventing cron/manual trigger overlap.
- **Discovery: checkBatchCompletion race**: Re-reads batch status after 60s Lidarr wait. Added `expectedStatus` parameter to `updateBatchStatus` optimistic locking for belt-and-suspenders protection.
- **Discovery: album status reset on regeneration**: `discoveryAlbum.upsert()` update branch no longer sets `status: "ACTIVE"`, preserving user's LIKED/DELETED decisions.
- **Scanner: ownedAlbum duplicate constraint violation**: Replaced `create()` with `upsert()` using compound key.
- **Streaming: transcodedFile duplicate constraint violation**: Replaced `create()` with `upsert()` on `cachePath`.
- **Downloads: notification retry creates duplicates**: Added dedup check before `downloadJob.create()` at all 3 retry handlers.
- **Webhook: unnecessary Lidarr API calls**: Skip reconciliation when no processing download jobs exist.
- **Infrastructure: audio-analyzer supervisor autorestart**: Changed from `unexpected` to `true` (matching backend fix).
- **Infrastructure: Redis startup race**: Added Redis readiness loop to `wait-for-db.sh` with separate counter. Backend supervisor changed to `autorestart=true`.
- **Python: deprecated datetime.utcnow()**: Replaced with `datetime.now(timezone.utc)`.

### Added

- 37 new tests across 9 test files covering enrichment state machine, idempotency guards, queue dedup, notification dedup, and Python optimistic locking.

## [1.6.0-pre.2] - 2026-03-01 (nightly)

### Fixed

- **Enrichment: vibe progress jumps 0% to 100%**: CLAP analyzer reported completion via internal HTTP callbacks but never emitted SSE events. Added `enrichment:progress` SSE event type with broadcast support (`userId: "*"`), emitted from vibe success/failure endpoints. Frontend SSE handler invalidates the `enrichment-progress` query on each event for immediate re-fetch.
- **SSRF protection**: Added `validateUrlForFetch()` to podcast stream and download paths to block requests to internal networks.
- **CORS enforcement**: Reject unlisted CORS origins instead of allowing all.
- **Encryption KDF**: Always derive encryption key via SHA-256 with legacy fallback.
- **Query limits**: Clamp `/plays` limit to max 200.
- **Webhook secret comparison**: Use `crypto.timingSafeEqual` for timing-safe webhook secret validation.
- **Webhook log spam**: Rate-limit missing webhook secret warning to once per process.
- **Stream TTL sweep**: Add 1-hour TTL sweep for stale `activeStreams` entries.
- **Transcode race condition**: Deduplicate concurrent transcodes via in-flight map.
- **Streaming singleton**: Make `AudioStreamingService` a singleton to prevent duplicate instances.
- **Enrichment reset**: Exclude processing tracks from full enrichment reset.
- **Image cache eviction**: Add LRU eviction to `useImageColor` localStorage cache (max 500 entries).
- **Preview audio leak**: Remove old preview audio elements from map when switching tracks.
- **Keyboard shortcut re-renders**: Move keyboard shortcut deps to refs for stable effect.
- **Player polling loop**: Move `lastServerSync`/queue/index/shuffle to refs in poll effect.
- **Queue desync on track removal**: Handle removing current track from middle of queue.
- **Overlay re-open on auto-advance**: Don't re-open overlay on auto-advance after first play.
- **Previous track restart**: Restart current track if position > 3s on previous button press.
- **Podcast detection**: Split podcast composite ID before URL comparison.

## [1.6.0-pre.1] - 2026-02-28

### Added

- **Synchronized lyrics**: LRCLIB integration fetches timed `.lrc` lyrics during library scan. Full-player and overlay-player display synced lyrics with a 3-line stacked view (previous/current/next). Lyrics toggle in activity panel with owner-based priority so Discovery settings don't override an active lyrics view.
- **LRCLIB rate limiting**: Lyrics API calls go through the global rate limiter (2 req/s, concurrency 1) to respect upstream limits.

### Fixed

- **Enrichment pipeline**: Fixed 7 issues -- vibe re-run no-ops (dedup cache not cleared), completion notification never firing (dead in-memory counters replaced with DB query), infinite artist retry loop (final attempt reset status to pending), phantom state after shutdown, podcast failures excluded from counts, orphaned frontend type, and removed dead vibe reset endpoint.
- **Feature flags go stale**: Now polls every 60s instead of fetching once on mount.
- **Mood mixer threshold mismatch**: Frontend threshold now matches backend minimum (8 tracks).
- **iOS Safari audio playback**: Reset stale network retry count on preload swap, removed competing silence keepalive from resume gesture, guarded redundant `play()` calls, pre-set track ref for deterministic deduplication, and capped error cascade at 3 consecutive failures.
- **iOS AirPod/lock-screen resume**: Silence keepalive `prime()` in the MediaSession play handler consumed the iOS user gesture budget before the actual audio resume. Moved keepalive priming to the pause handler so the play handler's full gesture is available for `tryResume()`.
- **Audio analyzer retry loop**: Failed tracks had retry count reset to 0 on re-queue, bypassing the max-retries guard. Now preserves count so broken tracks are excluded after 3 attempts.
- **CLAP search timeouts**: Model unloaded after 10s idle when all tracks were embedded, causing ~20s cold-start on every vibe search. Now uses standard 5-minute idle timeout. Backend search timeout increased to 60s.

## [1.5.11] - 2026-02-27

### Added

- **#25** Full playlist pagination for Spotify and Deezer imports -- playlists of any size are now fully imported instead of silently capping at 100 (Spotify) or 25 (Deezer) tracks. Paginated fetch with rate limit handling, partial result recovery, and SSE progress reporting ("Fetching tracks: X of Y...").
- **#8** Configurable Lidarr quality and metadata profiles -- previously hardcoded to profile ID 1. New dropdowns in Settings > Download Services appear after a successful connection test, populated from Lidarr's API. Stored in system settings and used for all artist/album additions.

## [1.5.10] - 2026-02-27

### Added

- **#122** `DISABLE_CLAP=true` environment variable to disable the CLAP audio embedding analyzer on startup in the all-in-one container (useful for low-memory deployments)
- **#123** Foobar2000-style track title formatting in Settings > Playback -- configure a format string with `%field%`, `[conditional blocks]`, `$if2()`, `$filepart()` syntax; applied in playlist view
- **#124** Cancelling a playlist import now creates a partial playlist from all tracks already matched to your library, instead of discarding progress

### Fixed

- **#124** Cancel button previously promised "Playlist will be created with tracks downloaded so far" but discarded all progress -- now delivers on that promise
- **iOS lock screen controls inverted**: MediaSession `playbackState` was driven by React `useEffect` on `isPlaying` state, which fires asynchronously after render -- not synchronously with the actual audio state change. This caused lock screen controls to show the opposite state (play when playing, pause when paused). Rewrote MediaSession to drive `playbackState` directly from `audioEngine` events, call the engine directly from action handlers to preserve iOS user-gesture context, and use ref-based one-time handler registration to avoid re-registration churn.
- **Favicon showing old Lidify icon or wrong Kima logo**: Browser tab showed the pre-rebrand Lidify favicon. Replaced with the waveform-only icon generated from `kima-black.webp` as a proper multi-size ICO (16/32/48/64/128/256px) with tight cropping so the waveform fills the tab space.
- **Enrichment pipeline: no periodic vibe sweep**: The enrichment cycle had no phase for queueing vibe/CLAP embedding jobs. The only automatic path was a lossy pub/sub event from Essentia completion -- if missed (crash, restart, migration wipe), tracks were orphaned forever. Added Phase 5 that sweeps for tracks with completed audio but missing embedding rows via LEFT JOIN.
- **Enrichment pipeline: crash recovery dead end**: Crash recovery reset `vibeAnalysisStatus` from `processing` to `null`, which nothing in the regular cycle re-queued. Changed to reset to `pending` so the periodic sweep picks them up.
- **Enrichment pipeline: CLAP analyzer permanent death**: When enrichment was stopped, the backend sent a stop command causing the CLAP analyzer to exit cleanly (code 0). Supervisor's `autorestart=unexpected` treated this as expected and never restarted. Changed to `autorestart=true` and removed the stop signal entirely -- the analyzer has its own idle timeout.
- **Enrichment pipeline: completion never triggers**: `isFullyComplete` required `clapCompleted + clapFailed >= trackTotal`, which was impossible after `track_embeddings` was wiped by migration. Now checks for actual un-embedded tracks via LEFT JOIN.
- **Enrichment pipeline: "Reset Vibe Embeddings" incomplete**: `reRunVibeEmbeddingsOnly()` reset `vibeAnalysisStatus` but did not delete existing `track_embeddings` rows, so the re-queue query (which uses LEFT JOIN) silently skipped tracks that already had embeddings. Now deletes all embeddings first for full regeneration.
- **Feature detection: CLAP reported available when disabled**: When `DISABLE_CLAP=true` was set, `checkCLAP()` skipped the file-existence check but still fell through to heartbeat and data checks. If old embeddings existed in the database, it returned `true`, causing the vibe sweep to queue jobs that no CLAP worker would ever process. Now returns `false` immediately when disabled.
- **docker-compose.server.yml healthcheck using removed tool**: Healthcheck used `wget` which is removed from the production image during security hardening. Changed to `node /app/healthcheck.js` to match docker-compose.prod.yml.
- **#126 Subsonic JSON `getGenres.view` breaking Symfonium**: Genre responses used `#text` for the genre name in JSON output -- correct for XML but violates the Subsonic JSON convention which uses `value`. Symfonium's strict JSON parser rejected the response. Fixed `stripAttrPrefix()` to map `#text` to `value` in all JSON responses.
- **#126 Subsonic `getBookmarks.view` not implemented**: Symfonium calls `getBookmarks.view` during sync and expects a valid response with a `bookmarks` key. The endpoint hit the catch-all "not implemented" handler, returning an error without the required key. Added an empty stub returning `{ bookmarks: {} }`.
- **#91 Artist page only showing 5 popular tracks**: Frontend sliced popular tracks to 5 even though the backend returned 10. Now displays all 10.
- **#63 MusicBrainz base URL hardcoded**: MusicBrainz API URL was hardcoded, preventing use of self-hosted mirrors. Now configurable via `MUSICBRAINZ_BASE_URL` environment variable (defaults to `https://musicbrainz.org/ws/2`).

## [1.5.8] - 2026-02-26

### Fixed

- **Mobile playback: infinite network retry loop**: On mobile networks, transient `MEDIA_ERR_NETWORK` errors triggered a retry cycle that never terminated -- `canplay` and `playing` events reset the retry counter to 0 on every cycle, and `audio.load()` reset `currentTime` to 0, causing the "2-3 seconds then starts over" symptom. Fixed by removing the premature counter resets (counter now only resets on new track load) and saving/restoring playback position across retries.
- **Mobile playback: silence keepalive running during active playback**: The silence keepalive element (used to hold the iOS/Android audio session while paused in background) was started via `prime()` from a non-gesture context, then `stop()` failed to pause it because the `play()` promise hadn't resolved yet, making `el.paused` still true. Fixed by adding proper async play-promise tracking with a `pendingStop` flag, and removing the non-gesture `prime()`/`stop()` calls from the audio engine's `playing` event handler.
- **Mobile playback: play button tap fails to resume on iOS**: All in-app play buttons called `resume()` which only set React state; the actual `audio.play()` ran in a `useEffect` after re-render, outside the iOS user-gesture activation window. Fixed by adding a `resumeWithGesture()` helper that calls `audioEngine.tryResume()` and `silenceKeepalive.prime()` synchronously within the gesture context -- the same pattern already used by MediaSession lock-screen handlers. Applied across all 13 play/resume call sites.
- **Mobile playback: lock screen / notification controls unresponsive after app restore**: MediaSession action handlers were never registered when the app loaded with a server-restored track because the `hasPlayedLocallyRef` guard blocked registration, and the handler registration effect's dependency array was missing `isPlaying`, so it never re-ran when the flag was set. Fixed by adding `isPlaying` to the dependency array.
- **Cover art proxy transient fetch errors**: External cover art fetches that hit transient TCP errors (`ECONNRESET`, `ETIMEDOUT`, `UND_ERR_SOCKET`) now retry once with a 500ms delay before failing.

### Security

- **Error message leakage**: All ~82 backend route catch blocks replaced with a `safeError()` helper that logs the full error server-side but returns only `"Internal server error"` to the client. Prevents stack traces, file paths, and internal details from leaking to users.
- **SSRF protection on cover art proxy**: The cover-art proxy endpoint now validates URLs before fetching -- blocks private/loopback IPs, non-HTTP schemes, and resolves DNS to check for rebinding attacks. Audiobook cover paths also block directory traversal.
- **Login timing side-channel**: Login endpoint previously returned early on user-not-found, allowing username enumeration via response timing. Now runs a dummy bcrypt compare against an invalid hash to normalize response times regardless of whether the user exists.
- **Device link code generation**: Replaced `Math.random()` with `crypto.randomInt()` for cryptographically secure device link codes.
- **Unscoped user queries**: Added `select` clauses to all Prisma user queries that previously loaded full rows (including `passwordHash`) when only the ID or specific fields were needed.
- **Metrics endpoint authentication**: `/api/metrics` now requires authentication.
- **Registration gate**: Added `registrationOpen` system setting (default: closed) and rate limiter on the registration endpoint. After the first user is created, new registrations require an admin to explicitly open registration.
- **Admin password reset role check**: Fixed case mismatch (`"ADMIN"` vs `"admin"`) that could allow non-admin users to trigger password resets.

### Housekeeping

- Removed unused `sectionIndex` variables in audiobooks, home, and podcasts pages.
- Removed dead commented-out album cover grid code and unused imports in DiscoverHero.
- Fixed missing `useCallback` wrapper for `loadPresets` in MoodMixer.
- Added missing `previewLoadState` to effect dependency array in usePodcastData.

## [1.5.7] - 2026-02-23

### Added

- **BullMQ enrichment infrastructure**: Rewrote the entire enrichment pipeline on top of BullMQ v5, replacing the custom BLPOP/Redis queue loops. Artist, track, and podcast enrichment all run as proper BullMQ Worker instances with job-level pause, resume, and stop support. All queues are visible in the Bull Board admin dashboard. The orchestrator pushes jobs into BullMQ and uses a sentinel pattern to track when all jobs in a phase have completed before advancing.
- **Reactive vibe queuing**: The Essentia audio analyzer now publishes an `audio:analysis:complete` event to Redis when each track finishes. The CLAP service subscribes and immediately queues a vibe embedding job for that track — eliminating the previous polling-based approach where CLAP scanned the database on a fixed interval looking for newly-completed Essentia tracks.

### Fixed

- **PWA background audio session lost on iOS and Android**: Pausing from lock-screen / notification controls while the app was backgrounded caused iOS to reclaim the audio session, blocking any subsequent `audio.play()` call until the app was foregrounded. Fixes two related symptoms: (1) resuming from lock-screen controls appeared to do nothing until the app was opened, (2) music stopped after extended background playback during track transitions. Fixed by: calling `audioEngine.tryResume()` synchronously inside the MediaSession `play` handler (within the user-activation window iOS grants to MediaSession callbacks); adding a silent looping audio keepalive (`silence-keepalive.ts`) that holds the OS audio session while user audio is paused and the app is backgrounded; loading the next track directly from the `ended` event handler to eliminate the inter-track silence gap that triggered session reclaim; and adding `visibilitychange` / `pageshow` foreground recovery to retry playback if the engine is paused when the app returns to the foreground.
- **Discovery "Retry All" importing entire albums already in library**: The `POST /discover/retry-unavailable` endpoint fetched all raw `UnavailableAlbum` records for the week without applying the same three-level filter the `GET /current` endpoint uses before displaying them. As a result, clicking "Retry All" triggered full re-downloads of albums that were already present in the library (matched by discovery MBID, library MBID, or fuzzy title+artist). The retry handler now applies all three filters before creating download jobs, and deletes stale `UnavailableAlbum` records for albums already in the library so they do not reappear. Closes #34.
- **Mood-tags phase silently skipping all tracks**: `lastfmTags` was `NULL` for tracks that had been enriched before the column was added. The mood-tags enrichment phase queries `WHERE lastfmTags != '{}'`, which never matches `NULL` — so every track was silently skipped every cycle. Migration backfills all `NULL` values to `'{}'` and sets the column default, so newly enriched tracks are never NULL.
- **Docker image size (28.4 GB → 12.2 GB)**: Removed all CUDA and NVIDIA dependencies from the Docker image. The `audio-analyzer` and `audio-analyzer-clap` services now run on CPU-only PyTorch and TensorFlow. Changed pip installs to use the CPU-only PyTorch wheel index (`--index-url https://download.pytorch.org/whl/cpu`), replaced `tensorflow` with `tensorflow-cpu`, and installed `essentia-tensorflow --no-deps` to prevent pip from pulling the GPU TensorFlow variant as a transitive dependency. Removed `nvidia-cudnn-cu12`, `torchvision` (not imported), the `/opt/cudnn8` CUDA layer, and all NVIDIA library paths from the supervisor `LD_LIBRARY_PATH`. No regressions: TensorFlow confirmed running on CPU, all 9 MusiCNN classification heads load normally.
- **Docker build context bloat**: `frontend/node_modules/` (598 MB) and `frontend/.next/` (313 MB) were not excluded from the Docker build context. The `.dockerignore` `node_modules` pattern only matched root-level; changed to `**/node_modules`. Added `**/.next`. Combined these reduced the `COPY frontend/ ./` layer from 946 MB to ~50 MB.
- **Cover art fetch errors for temp-MBID albums**: Albums with temporary MBIDs (temp-*) were being passed to the Cover Art Archive API, causing 400 errors. Added validation to skip temp-MBIDs in artist enrichment and data cache.
- **VIBE-VOCAB vocabulary file missing**: The vocabulary JSON file wasn't being copied to the Docker image because TypeScript doesn't copy .json files automatically. Added explicit import to force tsc to copy it.
- **Redis memory overcommit warning**: Added `vm.overcommit_memory=1` sysctl to docker-compose.prod.yml and docker-compose.server.yml.
- **Z-index stacking order**: MiniPlayer was z-50 (same tier as modals), causing it to appear above open dialogs due to DOM ordering. Established a consistent stacking hierarchy: MiniPlayer z-[45] → TopBar z-50 → VibeOverlay/toasts z-[55] → MobileSidebar backdrop z-[60] / drawer z-[70] → all modals z-[80] → nested confirm z-[85] → toast z-[100] → OverlayPlayer z-[9999]. MobileSidebar was also using non-standard `z-100` which is not a valid Tailwind class.
- **API token display overflowing viewport on iPhone**: The newly-generated token `<code>` block extended beyond the screen on narrow viewports due to missing `min-w-0` / `overflow-hidden` on its flex container; added both.
- **CLAP BullMQ worker crash on startup**: `import psycopg2` does not implicitly import `psycopg2.pool`; the BullMQ vibe worker was crashing immediately because `psycopg2.pool.ThreadedConnectionPool` was referenced without the submodule being imported. Added explicit `import psycopg2.pool`.
- **EnrichmentStateService Redis disconnect error**: Calling `disconnect()` on an already-closed Redis connection raised an unhandled error. The disconnect is now silenced when the connection is already in a closed state.
- **CLAP worker thread-safety**: All PostgreSQL calls in the CLAP BullMQ worker are now wrapped in `run_in_executor` so they execute on a thread-pool thread rather than blocking the asyncio event loop. Connection pool is initialized once per process and shared safely across concurrent jobs.

## [1.5.5] - 2026-02-21

### Added

- **OpenSubsonic / Subsonic API**: Native client support for Amperfy, Symfonium, DSub, Ultrasonic, Finamp, and any other Subsonic-compatible app
  - Full Subsonic REST API v1.16.1 compatibility, with OpenSubsonic extensions declared
  - **MD5 token auth** — standard Subsonic auth now supported; enter your Kima API token as the password in your client app; the server verifies `md5(token + salt)` against stored API keys, avoiding any need to store plaintext login passwords
  - **OpenSubsonic `apiKey` auth** — generate per-client tokens in Settings > Native Apps; tokens can be named and revoked individually
  - **Endpoints implemented**: `ping`, `getArtists`, `getIndexes`, `getArtist`, `getAlbum`, `getSong`, `getAlbumList2`, `getAlbumList`, `getGenres`, `search3`, `search2`, `getRandomSongs`, `stream`, `download`, `getCoverArt`, `scrobble`, `getPlaylists`, `getPlaylist`, `createPlaylist`, `updatePlaylist`, `deletePlaylist`, `getUser`, `getStarred`, `getStarred2`, `star`, `unstar`, `getArtistInfo2`
  - **Enrichment-aware genres** — genre fields on albums, songs, and search results are sourced from Last.fm-enriched artist tags rather than static file tags; `getGenres` aggregates across the enriched artist catalogue
  - **Enrichment-aware biographies** — `getArtistInfo2` returns the user-edited summary when present, otherwise the Last.fm biography
  - **HTTP 206 range support** on `stream.view` for seek-capable clients and Firefox/Safari
  - Scrobbles recorded as `SUBSONIC` listen source
  - DISCOVER-location albums are excluded from all library views
- **Named API tokens** — Settings > Native Apps token generator now accepts a client name (e.g., "Amperfy", "Symfonium"); previously all tokens were named "Subsonic"
- **Public server URL setting** — admins can pin a persistent server URL in Settings > Storage; the Native Apps panel reads this URL and falls back to the browser origin when unset

### Fixed

- **Subsonic `contentType` and `suffix` wrong for FLAC/MP3**: The library scanner stores codec names (`FLAC`, `MPEG 1 Layer 3`) rather than MIME types. Added `normalizeMime()` to translate codec names to proper MIME types before surfacing them to clients — fixes clients that refused to play tracks due to unrecognised content types
- **`createPlaylist` returned empty response**: Per OpenSubsonic spec (since 1.14.0), `createPlaylist` must return the full playlist object. Now returns the same shape as `getPlaylist`
- **DISCOVER albums leaking into search and random**: `getRandomSongs` raw SQL and the `search3`/`search2` shared service had no location filter, allowing DISCOVER-only albums to appear in results. Both are now filtered to `LIBRARY` location only
- **PWA icons**: Replaced placeholder icons with the Kima brand — amber diagonal gradient with radial bloom; solid black background for maskable variants; `apple-touch-icon` added; MediaSession fallback artwork wired up
- **Frontend lint errors** (pre-existing): `let sectionIndex` changed to `const` in three pages; `setPreviewLoadState` moved inside the async function to avoid calling setState synchronously in a `useEffect`
- **Vibe orphaned-completed tracks**: Tracks where `vibeAnalysisStatus = 'completed'` but no embedding row exists (left over from the `reduce_embedding_dimension` migration) are now detected and reset each enrichment cycle so they re-enter the CLAP queue

## [1.5.4] - 2026-02-21

### Fixed

- **Vibe embeddings never starting**: `queueVibeEmbeddings` only checked for `NULL` or `'failed'` status, but the `add_vibe_analysis_fields` migration set the column default to `'pending'` — every track was silently skipped forever. Added `'pending'` to the WHERE clause.
- **CLAP infinite retry**: Added `VIBE_MAX_RETRIES` SQL guard to `queueVibeEmbeddings` so permanently-failed tracks (retry count ≥ 3) are never re-queued. Fixed off-by-one: cleanup used `>=` (giving 2 resets) instead of `>` (giving the correct 3).
- **Null byte crash in music scanner**: ASCII control characters in ID3 tags (e.g. embedded null bytes) caused PostgreSQL query failures. `sanitizeTagString()` now strips control chars from title, artist, and album tags before any DB write.
- **Soulseek stuck downloads cycling**: Downloads removed from the active list on timeout or stream error were not removed from `SlskClient.downloads`, causing the slot to be permanently occupied. Added `removeDownload()` and called it in all three error paths (timeout, download stream error, write stream error).
- **Artist enrichment duplicate MBID race condition**: Two artists resolving to the same real MBID simultaneously caused a Prisma `P2002` unique constraint violation, leaving one artist stuck in `processing`. The error is now caught specifically — the duplicate is immediately marked `unresolvable` with a warning log.
- **Admin vibe retry silently skipping tracks**: `POST /vibe/retry` reset `EnrichmentFailure.retryCount` but left `Track.vibeAnalysisRetryCount` at its max value, causing the SQL guard in `queueVibeEmbeddings` to silently skip the track forever. Both counts are now reset together.
- **Preview job missing ownership check**: Spotify preview jobs stored in Redis had no `userId` — any authenticated user could read or consume another user's preview result. `userId` is now stored in the Redis payload and validated on both `GET /preview/:jobId` and `POST /import`.
- **Playlist import DB pool exhaustion**: `matchTrack` inside `startImport` used an unbounded `Promise.all`, saturating the connection pool on large playlists. Wrapped with `pLimit(8)`.
- **PWA safe area double-inset on iOS**: `body` padding and `AuthenticatedLayout` margin both applied `env(safe-area-inset-*)`, doubling the inset gap. Replaced with `--standalone-safe-area-top/bottom` CSS custom properties that default to `0px` in browser mode and are set to the real env values only inside `@media (display-mode: standalone)`. Fixes both the double-inset on iOS PWA and the Vivaldi browser over-inset.
- **Mobile bottom content gap**: Removed the 96px bottom padding (`pb-24`) reserved for the mini player. The player is swipeable so the padding is no longer needed.

## [1.5.3] - 2026-02-18

### Fixed

- **Circuit breaker `circuitOpenedAt` drift**: `failureCount >= CIRCUIT_BREAKER_THRESHOLD` stayed true after threshold failures, resetting `circuitOpenedAt` on every subsequent `onFailure()` call — the same rolling-timestamp problem as `lastFailureTime`. Added `&& this.circuitOpenedAt === null` to enforce the single-write invariant.
- **Circuit breaker deadlock**: `shouldAttemptReset()` measured time since last failure, which resets every cleanup cycle, so the 5-minute recovery window never expired. Fixed by recording `circuitOpenedAt` at the moment the breaker first opens and measuring from that fixed point.
- **`recordSuccess()` race condition**: Success detection bracketed only `cleanupStaleProcessing()` — a millisecond window that never captured Python completions (~14s batch cadence). Replaced with `audioLastCycleCompletedCount` tracked across cycles; `recordSuccess()` fires whenever the completed count grows since the previous cycle.
- **CLAP vibe queue self-heal**: `queueVibeEmbeddings` filtered `vibeAnalysisStatus = 'pending'`, skipping thousands of tracks left as `'completed'` after the `reduce_embedding_dimension` migration dropped their embeddings. Changed filter to `<> 'processing'` so `te.track_id IS NULL` (actual embedding existence) is the source of truth.

## [1.5.2] - 2026-02-18

### Fixed

- **Audio analysis enrichment deadlock**: Three compounding bugs caused enrichment to deadlock after 12+ hours of operation.
  - `runFullEnrichment` reset `analysisStatus` to `pending` without clearing `analysisRetryCount`, silently orphaning tracks the Python analyzer would never pick up (it ignores tracks with `retryCount >= MAX_RETRIES`).
  - `queueAudioAnalysis` had no `retryCount` filter, queuing tracks Python ignores — these timed out and fed false positives to the circuit breaker.
  - The circuit breaker fired on `permanentlyFailedCount > 0`, which is expected cleanup behavior, making it permanently unrecoverable — it reopened immediately on every `HALF_OPEN` attempt.

## [1.5.1] - 2026-02-18

### Fixed

- **SSE streaming through Next.js proxy**: SSE events were buffered by Next.js rewrites, breaking real-time Soulseek search results and download progress in production. Added a dedicated Next.js API route (`app/api/events/route.ts`) that streams SSE responses directly, bypassing the buffering rewrite proxy.
- **CLAP analyzer startup contention**: CLAP model loaded eagerly on container boot (~20s of CPU/memory), competing with the Essentia audio analyzer during startup. Model now loads lazily on first job, which only arrives after audio analysis completes.

## [1.5.0] - 2026-02-17

### Changed

- **REBRAND**: Project renamed from Lidify to Kima
- Repository moved to `kima-hub` on GitHub
- Docker images now published as `chevron7locked/kima`
- All user-facing references updated across codebase
- First official release under Kima branding
- **Soulseek credential changes**: Settings and onboarding now reset and reconnect Soulseek immediately instead of just disconnecting
- **Soulseek search timeout**: Reduced from 45s to 10s for faster UI response (200+ results stream well within that window)
- **Search result streaming**: Low-quality results (< 128kbps MP3) filtered before streaming to UI, capped at 200 streamed results per search

### Added

- **Album-level Soulseek search**: Discovery downloads use a single album-wide search query with directory grouping and fuzzy title matching, reducing download time from ~15 minutes to ~15-30 seconds
- **SSE-based Soulseek search**: Search results stream to the browser in real-time via Server-Sent Events instead of waiting for the full search to complete
- **Multi-tab audio sync**: BroadcastChannel API prevents multiple browser tabs from playing audio simultaneously -- new tab claims playback, other tabs pause
- **Network error retry**: Audio engine retries on network errors with exponential backoff (2s, 4s) before surfacing the failure
- **Stream eviction notification**: Users see "Playback interrupted -- stream may have been taken by another session" instead of a generic error
- **Stuck discovery batch recovery**: Batches stuck in scanning state are automatically recovered after 10 minutes and force-failed after 30 minutes
- **Stuck Spotify import recovery**: Spotify imports stuck in scanning or downloading states are automatically detected and recovered by the queue cleaner
- **Manual download activity feed**: Soulseek manual downloads now emit `download:complete` events and appear in the activity feed
- **Critical Reliability Fixes**: Eliminated Soulseek connection race conditions with distributed locks
- **100% Webhook Reliability**: Event sourcing with PostgreSQL persistence
- **Download Deduplication**: Database unique constraint prevents duplicate jobs
- **Discovery Batch Locking**: Optimistic locking with version field
- **Redis State Persistence**: Search sessions, blocklists, and cache layer
- **Prometheus Metrics**: Full instrumentation at `/metrics` endpoint
- **Automatic Data Cleanup**: 30-60 day retention policies
- **Database-First Configuration**: Encrypted sensitive credentials with runtime updates
- **Automatic Database Baselining**: Seamless migration for existing databases
- **Complete Type Safety**: Eliminated all `as any` assertions
- **Typed Error Handling**: User-friendly error messages with proper HTTP codes

### Fixed

- **Discovery download timeout**: Album-level search eliminates the per-track search overhead (13 tracks x 5 strategies x 15s) that caused 300s acquisition timeouts
- **Worker scheduling starvation**: `setTimeout` rescheduling moved into `finally` blocks so worker cycles always reschedule, even when pile-up guards cause early return
- **Concurrent discovery generation**: Distributed lock (`discover:generate:{userId}`, 30s TTL) prevents duplicate batches when the generate button is clicked rapidly
- **Recovery scan routing**: Fixed source strings (`"discover-weekly-completion"`, `"spotify-import"`) so recovered stuck scans trigger the correct post-scan handlers instead of silently completing
- **Unbounded scan re-queuing**: Added deduplication flags so stuck batches aren't re-queued by the queue cleaner every 30 seconds
- **buildFinalPlaylist idempotency**: Early return guard prevents duplicate playlist generation if the method is called multiple times for the same batch
- **MediaError SSR safety**: Replaced browser-only `MediaError.MEDIA_ERR_NETWORK` with literal value `2` for Next.js server-side rendering compatibility
- **Soulseek search session leak**: Sessions capped at 50 with oldest-eviction to prevent unbounded Map growth
- **Soulseek cooldown Map leak**: Added 5-minute periodic cleanup of expired entries from connection cooldown Maps, cleared on both `disconnect()` and `forceDisconnect()`
- **Unhandled promise rejection**: Wrapped fire-and-forget search `.then()`/`.catch()` handler bodies in try/catch
- **Batch download fault tolerance**: Replaced `Promise.all` with `Promise.allSettled` in album search download phase and per-track batch search/download phases so one failure doesn't abort the entire batch
- **SSE connection establishment**: Added `res.flushHeaders()` and per-message `flush()` calls to ensure SSE data reaches the client immediately through reverse proxies

### Removed

- Debug `console.log` statements from SSE event route and Soulseek search route
- Dead `playback-released` BroadcastChannel broadcast code from audio player
- Animated search background gradient (replaced with cleaner static layout)

### Infrastructure

- Redis-based distributed locking for race condition prevention
- Webhook event store with automatic retry and reconciliation
- Comprehensive type definitions for Lidarr and Soulseek APIs
- Architecture Decision Records (ADRs) documenting key technical choices

## [1.4.3] - 2026-02-08

### Fixed

- **Backend unresponsiveness after hours of uptime:** Replaced `setInterval` with self-rescheduling `setTimeout` for the 2-minute reconciliation cycle and 5-minute Lidarr cleanup cycle in `workers/index.ts`. Previously, `setInterval` fired unconditionally every 2/5 minutes regardless of whether the previous cycle had completed. Since `withTimeout()` resolves via `Promise.race` but never cancels the underlying operation, timed-out operations continued running as zombies. Over hours, hundreds of concurrent zombie operations accumulated, starving the event loop and exhausting database connections and network sockets. Each cycle now waits for the previous one to fully complete before scheduling the next, making pile-up impossible.

## [1.4.2] - 2026-02-07

### Added

- **GPU acceleration:** CLAP vibe embeddings use GPU when available (NVIDIA Container Toolkit required); MusicCNN stays on CPU where it performs better due to small model size
- **GPU documentation:** README section with install commands for NVIDIA Container Toolkit (Fedora/Nobara/RHEL and Ubuntu/Debian), docker-compose GPU config, and verification steps
- **Model idle unloading:** Both MusicCNN and CLAP analyzers unload ML models after idle timeout, freeing 2-4 GB of RAM when not processing
- **Immediate model unload:** Analyzers detect when all work is complete and unload models immediately instead of waiting for the idle timeout
- **CLAP progress reporting:** Enrichment progress endpoint now includes CLAP processing count and queue length for accurate UI status
- **Discovery similar artists:** Search discover endpoint returns musically similar artists (via Last.fm `getSimilar`) separately from text-match results
- **Alias resolution banner:** UI banner shown when Last.fm resolves an artist name alias (e.g., "of mice" -> "Of Mice & Men")

### Fixed

- **Case-sensitive artist search ([#64](https://github.com/Chevron7Locked/kima-hub/issues/64)):** Added PostgreSQL tsvector search with ILIKE fallback; all artist/album/track searches are now case-insensitive
- **Circuit breaker false trips:** Audio analysis cleanup circuit breaker now counts cleanup runs instead of individual tracks, preventing premature breaker trips on large batches of stale tracks
- **DB reconciliation race condition:** Analyzer marks tracks as `processing` in the database before pushing to Redis queue, preventing the backend from double-queuing the same tracks
- **Enrichment completion detection:** `isFullyComplete` now checks CLAP processing count and queue length, not just completed vs total
- **Search special characters:** `queryToTsquery` strips non-word characters and filters empty terms, preventing PostgreSQL syntax errors on queries like `"&"` or `"..."`
- **NaN pagination limit:** Search endpoints guard against `NaN` limit values from malformed query params
- **Discovery cache key collisions:** Normalized cache keys (lowercase, trimmed, collapsed whitespace) prevent duplicate cache entries for equivalent queries
- **Worker resize pool churn:** Added 5-second debounce to worker count changes from the UI slider, preventing rapid pool destroy/recreate cycles

### Performance

- **malloc_trim memory recovery:** Both analyzers call `malloc_trim(0)` after unloading models, forcing glibc to return freed pages to the OS (6.5 GB active -> 2.0 GB idle)
- **MusicCNN worker pool auto-shutdown:** Worker pool shuts down when no pending work remains, freeing process pool memory without waiting for idle timeout
- **Enrichment queue batch size:** Reduced from 50 to 10 to match analyzer batch size, preventing buildup of stale `processing` tracks
- **Search with tsvector indexes:** Artist, album, and track tables now have generated tsvector columns with GIN indexes for fast full-text search
- **Discovery endpoint parallelized:** Artist search, similar artists, and Deezer image lookups run concurrently instead of sequentially

### Changed

- **Audio streaming range parser:** Replaced Express `res.sendFile()` with custom range parser supporting suffix ranges (`bytes=-N`) and proper 416 responses -- fixes Firefox/Safari streaming issues on large FLAC files
- **Similar artists separation:** Discovery results now split into `results` (text matches) and `similarArtists` (musically similar via Last.fm), replacing the mixed array
- **Last.fm search tightened:** Removed `getSimilarArtists` padding from `searchArtists()` and raised fuzzy match threshold from 50 to 75 to reduce false positives (e.g., "Gothica" matching "Mothica")

### Removed

- Dead enrichment worker (`backend/src/workers/enrichment.ts`) and mood bucket worker (`backend/src/workers/moodBucketWorker.ts`) -- functionality consolidated into unified enrichment worker
- Unused `useDebouncedValue` hook (replaced by `useDebounce` from search hooks)

### Contributors

- @Allram - Soulseek import fix ([#85](https://github.com/Chevron7Locked/kima-hub/pull/85))

## [1.4.1] - 2026-02-06

### Fixed

- **Doubled audio stream on next-track:** Fixed race condition where clicking next/previous played two streams simultaneously by making track-change cleanup synchronous and guarding the play/pause effect during loading
- **Soulseek download returns 400 (#101):** Frontend now sends parsed title to the download endpoint; backend derives artist/title from filename when not provided instead of rejecting the request
- **Admin password reset (#97):** Added `ADMIN_RESET_PASSWORD` environment variable support -- set it and restart to reset the admin password, then remove the variable
- **Retry failed audio analysis UI (#79):** Added "Retry Failed Analysis" button in Settings that resets permanently failed tracks back to pending for re-processing
- **Podcast auto-refresh (#81):** Podcasts now automatically refresh during the enrichment cycle (hourly), checking RSS feeds for new episodes without manual intervention
- **Compilation track matching (#70):** Added title-only fallback matching strategy for playlist reconciliation -- when album artist doesn't match (e.g. "Various Artists" compilations), tracks are matched by title with artist similarity scoring
- **Soulseek documentation (#27):** Expanded README with detailed Soulseek integration documentation covering setup, search, download workflow, and limitations
- **Admin route hardening:** Added `requireAdmin` middleware to onboarding config routes and stale job cleanup endpoint
- **2FA userId leak:** Removed userId from 2FA challenge response (information disclosure)
- **Queue bugs:** Fixed cancelJob/refreshJobMatches not persisting state, clear button was no-op, reorder not restarting track, shuffle indices not updating on removeFromQueue
- **Infinite re-render:** Fixed useAlbumData error handling causing infinite re-render loop
- **2FA status not loading:** Fixed AccountSection not loading 2FA status on mount
- **Password change error key mismatch:** Fixed error key mismatch in AccountSection password change handler
- **Discovery polling leak:** Fixed polling never stopping on batch failure
- **Timer leak:** Fixed withTimeout not clearing timer in enrichment worker
- **Audio play rejection:** Fixed unhandled promise rejection on audio.play()
- **Library tab validation:** Added tab parameter validation in library page
- **Onboarding state:** Separated success/error state in onboarding page
- **Audio analysis race condition (#79):** CLAP analyzer was clobbering Essentia's `analysisStatus` field, causing completed tracks to be reset and permanently failed after 3 cycles; both Python analyzers now check for existing embeddings before resetting
- **Enrichment completion check:** `isFullyComplete` now includes CLAP vibe embeddings, not just audio analysis
- **Enrichment UI resilience:** Added `keepPreviousData` and loading/error states to enrichment progress query so the settings block doesn't vanish on failed refetch

### Performance

- **Recommendation N+1 queries:** Eliminated N+1 queries in all 3 recommendation endpoints (60+ queries down to 3-5)
- **Idle worker pool shutdown:** Essentia analyzer shuts down its 8-worker process pool (~5.6 GB) after idle period, lazily restarts when work arrives

### Changed

- **Shared utility consolidation:** Replaced 10 inline `formatDuration` copies with shared `formatTime`/`formatDuration`, extracted `formatNumber` to shared utility, consolidated inline Fisher-Yates shuffle with shared `shuffleArray`
- **Player hook extraction:** Extracted shared `useMediaInfo` hook, eliminating ~120 lines of duplicated media info logic across MiniPlayer, FullPlayer, and OverlayPlayer
- **Preview hook consolidation:** Consolidated artist/album preview hooks into shared `useTrackPreview`
- **Redundant logging cleanup:** Removed console.error calls redundant with toast notifications or re-thrown errors

### Removed

- Dead player files: VibeOverlay, VibeGraph, VibeOverlayContainer, enhanced-vibe-test page
- Dead code: trackEnrichment.ts, discover/types/index.ts, unused artist barrel file
- Unused exports: `playTrack` from useLibraryActions, `useTrackDisplayData`/`TrackDisplayData` from useMetadataDisplay
- Unused `streamLimiter` middleware
- Deprecated `radiosByGenre` from browse API (Deezer radio requires account; internal library radio used instead)

## [1.4.0] - 2026-02-05

### Performance

- **Sequential audio/vibe enrichment:** Vibe phase skips when audio analysis is still running, preventing concurrent CPU-intensive Python analyzers from competing for resources
- **Faster enrichment cycles:** Reduced cycle interval from 30s to 5s; the rate limiter already handles API throttling, making the extra delay redundant
- **GPU auto-detection (CLAP):** PyTorch-based CLAP vibe embeddings auto-detect and use GPU when available, falling back to CPU
- **GPU auto-detection (Essentia):** TensorFlow-based audio analysis detects GPU with memory growth enabled, with device logging on startup

### Changed

- **Enrichment orchestration simplified:** Replaced 4 phase functions with duplicated stop/pause handling with a generic `runPhase()` executor and `shouldHaltCycle()` helper

### Fixed

- **Docker frontend routing:** Fixed `NEXT_PUBLIC_BACKEND_URL` build-time env var in Dockerfile so the frontend correctly proxies API requests to the backend
- **Next.js rewrite proxy:** Updated rewrite config to use `NEXT_PUBLIC_BACKEND_URL` for consistent build-time/runtime behavior
- **False lite mode on startup:** Feature detection now checks for analyzer scripts on disk, preventing false "lite mode" display before analyzers send their first heartbeat
- **Removed playback error banner:** Removed the red error bar from all player components (FullPlayer, MiniPlayer, OverlayPlayer) that displayed raw Howler.js error codes
- **Enrichment failure notifications:** Replaced aggressive per-cycle error banner with a single notification through the notification system when enrichment completes with failures

## [1.3.9] - 2026-02-04

### Fixed

- **Audio analysis cleanup:** Fixed race condition in audio analysis cleanup that could reset tracks still being processed

## [1.3.8] - 2026-02-03

### Fixed

- **Enrichment:** CLAP queue and failure cleanup fixes for enrichment debug mode

## [1.3.7] - 2026-02-01

### Added

#### CLAP Audio Analyzer (Major Feature)

New ML-based audio analysis using CLAP (Contrastive Language-Audio Pretraining) embeddings for semantic audio understanding.

- **CLAP Analyzer Service:** Python-based analyzer using Microsoft's CLAP model for generating audio embeddings
- **pgvector Integration:** Added PostgreSQL vector extension for efficient similarity search on embeddings
- **Vibe Similarity:** "Find similar tracks" feature using hybrid similarity (CLAP embeddings + BPM/key matching)
- **Vibe Explorer UI:** Test page for exploring audio similarity at `/vibe-ui-test`
- **Settings Integration:** CLAP embeddings progress display and configurable worker count in Settings
- **Enrichment Phase 4:** CLAP embedding generation integrated into enrichment pipeline

#### Feature Detection

Automatic detection of available analyzers with graceful degradation.

- **Feature Detection Service:** Backend service that monitors analyzer availability via Redis heartbeats
- **Features API:** New `/api/system/features` endpoint exposes available features to frontend
- **FeaturesProvider:** React context for feature availability throughout the app
- **Graceful UI:** Vibe button hidden when embeddings unavailable; analyzer controls greyed out in Settings
- **Onboarding:** Shows detected features instead of manual toggles

#### Docker & Deployment

- **Lite Mode:** New `docker-compose.lite.yml` override for running without optional analyzers
- **All-in-One Image:** CLAP analyzer and pgvector included in main Docker image
- **Analyzer Profiles:** Optional services can be enabled/disabled via compose overrides

#### Other

- **Local Image Storage:** Artist images stored locally with artist counts
- **Hybrid Similarity Service:** Combines CLAP embeddings with BPM and musical key for better matches
- **BPM/Key Similarity Functions:** Database functions for musical attribute matching

### Fixed

- **CLAP Queue Name:** Corrected queue name to `audio:clap:queue`
- **CLAP Large Files:** Handle large audio files by chunking to avoid memory issues
- **CLAP Dependencies:** Added missing torchvision dependency and fixed model path
- **Embedding Index:** Added missing IVFFlat index to embedding migration for query performance
- **Library Page Performance:** Artist images now cache properly - removed JWT tokens from cover-art URLs that were breaking Service Worker and HTTP cache (tokens only added for CORS canvas access on detail pages)
- **Service Worker:** Increased image cache limit from 500 to 2000 entries for better coverage of large libraries

### Performance

- **CLAP Extraction:** Always extract middle 60s of audio for efficient embedding generation
- **CLAP Duration:** Pass duration from database to avoid file probe overhead
- **Vibe Query:** Use CTE to avoid duplicate embedding lookup in similarity queries
- **PopularArtistsGrid:** Added `memo()` wrapper to prevent unnecessary re-renders when parent state changes
- **FeaturedPlaylistsGrid:** Added `memo()` wrapper and `useCallback` for click handler to ensure child `PlaylistCard` memoization works correctly
- **Scan Reconciliation:** Fixed N+1 database query pattern - replaced per-job album lookups with single batched query, reducing ~250 queries to ~3 queries for 100 pending jobs

### Security

- **Vibe API:** Added internal auth to vibe failure endpoint

### Changed

- **Docker Profiles:** Replaced Docker profiles with override file approach for better compatibility
- **Mood Columns:** Marked as legacy in schema - may be derived from CLAP embeddings in future

## [1.3.5] - 2026-01-22

### Fixed

- **Audio preload:** Emit preload 'load' event asynchronously to prevent race condition during gapless playback

## [1.3.4] - 2026-01-22

### Added

- **Gapless playback:** Preload infrastructure and next-track preloading for seamless transitions
- **Infinite scroll:** Library artists, albums, and tracks now use infinite query pagination
- **CachedImage:** Migrated to Next.js Image component with proper type support

### Fixed

- **CSS hover performance:** Fixed hover state performance issues
- **Audio analyzer:** Fixed Enhanced mode detection
- **Onboarding:** Accessibility improvements
- **Audio format detection:** Simplified to prevent wrong decoder attempts
- **Audio cleanup:** Improved Howl instance cleanup to prevent memory leaks
- **Audio cleanup tracking:** Use Set for pending cleanup tracking
- **Redis connections:** Disconnect enrichmentStateService connections on shutdown

### Changed

- **Library page:** Optimized data fetching with tab-based queries and memoized delete handlers

## [1.3.3] - 2026-01-18

Comprehensive patch release addressing critical stability issues, performance improvements, and production readiness fixes. This release includes community-contributed fixes and extensive internal code quality improvements.

### Fixed

#### Critical (P1)

- **Docker:** PostgreSQL/Redis bind mount permission errors on Linux hosts ([#59](https://github.com/Chevron7Locked/kima-hub/issues/59)) - @arsaboo via [#62](https://github.com/Chevron7Locked/kima-hub/pull/62)
- **Audio Analyzer:** Memory consumption/OOM crashes with large libraries ([#21](https://github.com/Chevron7Locked/kima-hub/issues/21), [#26](https://github.com/Chevron7Locked/kima-hub/issues/26)) - @rustyricky via [#53](https://github.com/Chevron7Locked/kima-hub/pull/53)
- **LastFM:** ".map is not a function" crashes with obscure artists ([#37](https://github.com/Chevron7Locked/kima-hub/issues/37)) - @RustyJonez via [#39](https://github.com/Chevron7Locked/kima-hub/pull/39)
- **Wikidata:** 403 Forbidden errors from missing User-Agent header ([#57](https://github.com/Chevron7Locked/kima-hub/issues/57))
- **Downloads:** Singles directory creation race conditions ([#58](https://github.com/Chevron7Locked/kima-hub/issues/58))
- **Firefox:** FLAC playback stopping at ~4:34 mark on large files ([#42](https://github.com/Chevron7Locked/kima-hub/issues/42), [#17](https://github.com/Chevron7Locked/kima-hub/issues/17))
- **Downloads:** "Skip Track" fallback setting ignored, incorrectly falling back to Lidarr ([#68](https://github.com/Chevron7Locked/kima-hub/issues/68))
- **Auth:** Login "Internal Server Error" and "socket hang up" on NAS hardware ([#75](https://github.com/Chevron7Locked/kima-hub/issues/75))
- **Podcasts:** Seeking backward causing player crash and backend container hang
- **API:** Rate limiter crash with "trust proxy" validation error causing socket hang up
- **Downloads:** Duplicate download jobs created due to race condition (database-level locking fix)

#### Quality of Life (P2)

- **Desktop UI:** Added missing "Releases" link to desktop sidebar navigation ([#41](https://github.com/Chevron7Locked/kima-hub/issues/41))
- **iPhone:** Dynamic Island/notch overlapping TopBar buttons ([#54](https://github.com/Chevron7Locked/kima-hub/issues/54))
- **Album Discovery:** Cover Art Archive timeouts causing slow page loads (2s timeout added)
- **Wikimedia:** Image proxy 429 rate limiting due to incomplete User-Agent header

### Added

- **Selective Enrichment Controls:** Individual "Re-run" buttons for Artists, Mood Tags, and Audio Analysis in Settings
- **XSS Protection:** DOMPurify sanitization for artist biography HTML content
- **AbortController:** Proper fetch request cleanup on component unmount across all hooks

### Changed

- **Performance:** Removed on-demand image fetching from library endpoints (faster page loads)
- **Performance:** Added concurrency limit to Deezer preview fetching (prevents rate limiting)
- **Performance:** Corrected batching for on-demand artist image fetching
- **Soulseek:** Connection stability improvements with auto-disconnect on credential changes
- **Backend:** Production build now uses compiled JavaScript instead of tsx transpilation (faster startup, lower memory on NAS)

### Security

- **XSS Prevention:** Artist bios now sanitized with DOMPurify before rendering
- **Race Conditions:** Database-level locking prevents duplicate download job creation

### Technical Details

#### Community Fixes

- **Docker Permissions (#62):** Creates `/data/postgres` and `/data/redis` directories with proper ownership; validates write permissions at startup using `gosu <user> test -w`
- **Audio Analyzer Memory (#53):** TensorFlow GPU memory growth enabled; `MAX_ANALYZE_SECONDS` configurable (default 90s); explicit garbage collection in finally blocks
- **LastFM Normalization (#39):** `normalizeToArray()` utility wraps single-object API responses; protects 5 locations in artist discovery endpoints

#### Hotfixes

- **Wikidata User-Agent (#57):** All 4 API endpoints now use configured axios client with proper User-Agent header
- **Singles Directory (#58):** Replaced TOCTOU `existsSync()`+`mkdirSync()` pattern with idempotent `mkdir({recursive: true})`
- **Firefox FLAC (#42):** Replaced Express `res.sendFile()` with manual range request handling via `fs.createReadStream()` with proper `Content-Range` headers
- **Skip Track (#68):** Auto-fallback logic now only activates for undefined/null settings, respecting explicit "none" (Skip Track) preference
- **NAS Login (#75):** Backend now built with `tsc` and runs with `node dist/index.js`; proxy trust setting updated; session secret standardized
- **Podcast Seek:** AbortController cancels upstream requests on client disconnect; stream error handlers prevent crashes
- **Rate Limiter:** All rate limiter configurations disable proxy validation (`validate: { trustProxy: false }`)
- **Wikimedia Proxy:** User-Agent standardized to `"Lidify/1.0.0 (https://github.com/Chevron7Locked/kima-hub)"` across all external API calls

#### Production Readiness Improvements

Internal code quality and stability fixes discovered during production readiness review:

**Security:**
- ReDoS guard on `stripAlbumEdition()` regex (500 char input limit)
- Rate limiter path matching uses precise patterns instead of vulnerable `includes()` checks

**Race Conditions:**
- Spotify token refresh uses promise singleton pattern
- Import job state re-fetched after `checkImportCompletion()`
- useSoulseekSearch has cancellation flag pattern

**Memory Leaks:**
- failedUsers Map periodic cleanup (every 5 min)
- jobLoggers Map cleanup on all completion/failure paths

**Code Quality:**
- Async executor anti-pattern removed from Soulseek `searchTrack()`
- Timeout cleanup in catch blocks
- Proper error type narrowing (`catch (error: unknown)`)
- Null guards in artistNormalization functions
- Fisher-Yates shuffle replaces biased `Math.random()` sort
- Debug console.log statements removed/converted
- Empty catch blocks now have proper error handling
- Stale closures fixed with refs in event handlers
- Dead code and unused imports removed

**CSS:**
- Tailwind arbitrary value syntax corrected
- Duplicate z-index values removed

**Infrastructure:**
- Explicit database connection pool configuration
- Deezer album lookups routed through global rate limiter
- Consistent toast system usage

### Deferred to Future Release

- **PR #49** - Playlist visibility toggle (needs PR review)
- **PR #47** - Mood bucket tags (already implemented, verify and close)
- **PR #36** - Docker --user flag (needs security review)

### Contributors

Thanks to everyone who contributed to this release:

- @arsaboo - Docker bind mount permissions fix ([#62](https://github.com/Chevron7Locked/kima-hub/pull/62))
- @rustyricky - Audio analyzer memory limits ([#53](https://github.com/Chevron7Locked/kima-hub/pull/53))
- @RustyJonez - LastFM array normalization ([#39](https://github.com/Chevron7Locked/kima-hub/pull/39))
- @tombatossals - Testing and validation
- @zeknurn - Skip Track bug report ([#68](https://github.com/Chevron7Locked/kima-hub/issues/68))

---

## [1.3.2] - 2026-01-07

### Fixed
- Mobile scrolling blocked by pull-to-refresh component
- Pull-to-refresh component disabled

### Technical Details
- Root cause: CSS flex chain break (`h-full`) and touch event interference
- Implemented early return to bypass problematic wrapper while preserving child rendering

## [1.3.1] - 2026-01-07

### Fixed
- Production database schema mismatch causing SystemSettings endpoints to fail
- Added missing `downloadSource` and `primaryFailureFallback` columns to SystemSettings table

### Database Migrations
- `20260107000000_add_download_source_columns` - Idempotent migration adds missing columns with defaults

### Technical Details
- Root cause: Migration gap between squashed init migration and production database setup
- Uses PostgreSQL IF NOT EXISTS pattern for safe deployment across all environments
- Default values: `downloadSource='soulseek'`, `primaryFailureFallback='none'`

## [1.3.0] - 2026-01-06

### Added

- Multi-source download system with configurable Soulseek/Lidarr primary source and fallback options
- Configurable enrichment speed control (1-5x concurrency) in Settings > Cache & Automation
- Stale job cleanup button in Settings to clear stuck Discovery batches and downloads
- Mobile touch drag support for seek sliders on all player views
- Skip +/-30s buttons for audiobooks/podcasts on mobile players
- iOS PWA media controls support (Control Center and Lock Screen)
- Artist name alias resolution via Last.fm (e.g., "of mice" -> "Of Mice & Men")
- Library grid now supports 8 columns on ultra-wide displays (2xl breakpoint)
- Artist discography sorting options (Year/Date Added)
- Enrichment failure notifications with retry/skip modal
- Download history deduplication to prevent duplicate entries
- Utility function for normalizing API responses to arrays (`normalizeToArray`) - @tombatossals
- Keyword-based mood scoring for standard analysis mode tracks - @RustyJonez
- Global and route-level error boundaries for better error handling
- React Strict Mode for development quality checks
- Next.js image optimization enabled by default
- Mobile-aware animation rendering (GalaxyBackground disables particles on mobile)
- Accessibility motion preferences support (`prefers-reduced-motion`)
- Lazy loading for heavy components (MoodMixer, VibeOverlay, MetadataEditor)
- Bundle analyzer tooling (`npm run analyze`)
- Loading states for all 10 priority routes
- Skip links for keyboard navigation (WCAG 2.1 AA compliance)
- ARIA attributes on all interactive controls and navigation elements
- Toast notifications with ARIA live regions for screen readers
- Bull Board admin dashboard authentication (requires admin user)
- Lidarr webhook signature verification with configurable secret
- Encryption key validation on startup (prevents insecure defaults)
- Session cookie security (httpOnly, sameSite=strict, secure in production)
- Swagger API documentation authentication in production
- JWT token expiration (24h access tokens, 30d refresh tokens)
- JWT refresh token endpoint (`/api/auth/refresh`)
- Token version validation (password changes invalidate existing tokens)
- Download queue reconciliation on server startup (marks stale jobs as failed)
- Redis batch operations for cache warmup (MULTI/EXEC pipelining)
- Memory-efficient database-level shuffle (`ORDER BY RANDOM() LIMIT n`)
- Dynamic import caching in queue cleaner (lazy-load pattern)
- Database index for `DownloadJob.targetMbid` field
- PWA install prompt dismissal persistence (7-day cooldown)

### Fixed

- **Critical:** Audio analyzer crashes on libraries with non-ASCII filenames ([#6](https://github.com/Chevron7Locked/kima-hub/issues/6))
- **Critical:** Audio analyzer BrokenProcessPool after ~1900 tracks ([#21](https://github.com/Chevron7Locked/kima-hub/issues/21))
- **Critical:** Audio analyzer OOM kills with aggressive worker auto-scaling ([#26](https://github.com/Chevron7Locked/kima-hub/issues/26))
- **Critical:** Audio analyzer model downloads and volume mount conflicts ([#2](https://github.com/Chevron7Locked/kima-hub/issues/2))
- Radio stations playing songs from wrong decades due to remaster dates ([#43](https://github.com/Chevron7Locked/kima-hub/issues/43))
- Manual metadata editing failing with 500 errors ([#9](https://github.com/Chevron7Locked/kima-hub/issues/9))
- Active downloads not resolving after Lidarr successfully imports ([#31](https://github.com/Chevron7Locked/kima-hub/issues/31))
- Discovery playlist downloads failing for artists with large catalogs ([#34](https://github.com/Chevron7Locked/kima-hub/issues/34))
- Discovery batches stuck in "downloading" status indefinitely
- Audio analyzer rhythm extraction failures on short/silent audio ([#13](https://github.com/Chevron7Locked/kima-hub/issues/13))
- "Of Mice & Men" artist name truncated to "Of Mice" during scanning
- Edition variant albums (Remastered, Deluxe) failing with "No releases available"
- Downloads stuck in "Lidarr #1" state for 5 minutes before failing
- Download duplicate prevention race condition causing 10+ duplicate jobs
- Lidarr downloads incorrectly cancelled during temporary network issues
- Discovery Weekly track durations showing "NaN:NaN"
- Artist name search ampersand handling ("Earth, Wind & Fire")
- Vibe overlay display issues on mobile devices
- Pagination scroll behavior (now scrolls to top instead of bottom)
- LastFM API crashes when receiving single objects instead of arrays ([#37](https://github.com/Chevron7Locked/kima-hub/issues/37)) - @tombatossals
- Mood bucket infinite loop for tracks analyzed in standard mode ([#40](https://github.com/Chevron7Locked/kima-hub/issues/40)) - @RustyJonez
- Playlist visibility toggle not properly syncing hide/show state - @tombatossals
- Audio player time display showing current time exceeding total duration (e.g., "58:00 / 54:34")
- Progress bar could exceed 100% for long-form media with stale metadata
- Enrichment P2025 errors when retrying enrichment for deleted entities
- Download settings fallback not resetting when changing primary source
- SeekSlider touch events bubbling to parent OverlayPlayer swipe handlers
- Audiobook/podcast position showing 0:00 after page refresh instead of saved progress
- Volume slider showing no visual fill indicator for current level
- PWA install prompt reappearing after user dismissal

### Changed

- Audio analyzer default workers reduced from auto-scale to 2 (memory conservative)
- Audio analyzer Docker memory limits: 6GB limit, 2GB reservation
- Download status polling intervals: 5s (active) / 10s (idle) / 30s (none), previously 15s
- Library pagination options changed to 24/40/80/200 (divisible by 8-column grid)
- Lidarr download failure detection now has 90-second grace period (3 checks)
- Lidarr catalog population timeout increased from 45s to 60s
- Download notifications now use API-driven state instead of local pending state
- Enrichment stop button now gracefully finishes current item before stopping
- Per-album enrichment triggers immediately instead of waiting for batch completion
- Lidarr edition variant detection now proactive (enables `anyReleaseOk` before first search)
- Discovery system now uses AcquisitionService for unified album/track acquisition
- Podcast and audiobook time display now shows time remaining instead of total duration
- Edition variant albums automatically fall back to base title search when edition-specific search fails
- Stale pending downloads cleaned up after 2 minutes (was indefinite)
- Download source detection now prioritizes actual service availability over user preference

### Removed

- Artist delete buttons hidden on mobile to prevent accidental deletion
- Audio analyzer models volume mount (shadowed built-in models)

### Database Migrations Required

```bash
# Run Prisma migrations
cd backend
npx prisma migrate deploy
```

**New Schema Fields:**

- `Album.originalYear` - Stores original release year (separate from remaster dates)
- `SystemSettings.enrichmentConcurrency` - User-configurable enrichment speed (1-5)
- `SystemSettings.downloadSource` - Primary download source selection
- `SystemSettings.primaryFailureFallback` - Fallback behavior on primary source failure
- `SystemSettings.lidarrWebhookSecret` - Shared secret for Lidarr webhook signature verification
- `User.tokenVersion` - Version number for JWT token invalidation on password change
- `DownloadJob.targetMbid` - Index added for improved query performance

**Backfill Script (Optional):**

```bash
# Backfill originalYear for existing albums
cd backend
npx ts-node scripts/backfill-original-year.ts
```

### Breaking Changes

- None - All changes are backward compatible

### Security

- **Critical:** Bull Board admin dashboard now requires authenticated admin user
- **Critical:** Lidarr webhooks verify signature/secret before processing requests
- **Critical:** Encryption key validation on startup prevents insecure defaults
- Session cookies use secure settings in production (httpOnly, sameSite=strict, secure)
- Swagger API documentation requires authentication in production (unless `DOCS_PUBLIC=true`)
- JWT tokens have proper expiration (24h access, 30d refresh) with refresh token support
- Password changes invalidate all existing tokens via tokenVersion increment
- Transaction-based download job creation prevents race conditions
- Enrichment stop control no longer bypassed by worker state
- Download queue webhook handlers use Serializable isolation transactions
- Webhook race conditions protected with exponential backoff retry logic

---

## Release Notes

When deploying this update:

1. **Backup your database** before running migrations
2. **Set required environment variable** (if not already set):
   ```bash
   # Generate secure encryption key
   SETTINGS_ENCRYPTION_KEY=$(openssl rand -base64 32)
   ```
3. Run `npx prisma migrate deploy` in the backend directory
4. Optionally run the originalYear backfill script for era mix accuracy:
   ```bash
   cd backend
   npx ts-node scripts/backfill-original-year.ts
   ```
5. Clear Docker volumes for audio-analyzer if experiencing model issues:
   ```bash
   docker volume rm lidify_audio_analyzer_models 2>/dev/null || true
   docker compose build audio-analyzer --no-cache
   ```
6. Review Settings > Downloads for new multi-source download options
7. Review Settings > Cache for new enrichment speed control
8. Configure Lidarr webhook secret in Settings for webhook signature verification (recommended)
9. Review Settings > Security for JWT token settings

### Known Issues

- Pre-existing TypeScript errors in spotifyImport.ts matchTrack method (unrelated to this release)
- Simon & Garfunkel artist name may be truncated due to short second part (edge case, not blocking)

### Contributors

Big thanks to everyone who contributed, tested, and helped make this release happen:

- @tombatossals - LastFM API normalization utility ([#39](https://github.com/Chevron7Locked/kima-hub/pull/39)), playlist visibility toggle fix ([#49](https://github.com/Chevron7Locked/kima-hub/pull/49))
- @RustyJonez - Mood bucket standard mode keyword scoring ([#47](https://github.com/Chevron7Locked/kima-hub/pull/47))
- @iamiq - Audio analyzer crash reporting ([#2](https://github.com/Chevron7Locked/kima-hub/issues/2))
- @volcs0 - Memory pressure testing ([#26](https://github.com/Chevron7Locked/kima-hub/issues/26))
- @Osiriz - Long-running analysis testing ([#21](https://github.com/Chevron7Locked/kima-hub/issues/21))
- @hessonam - Non-ASCII character testing ([#6](https://github.com/Chevron7Locked/kima-hub/issues/6))
- @niles - RhythmExtractor edge case reporting ([#13](https://github.com/Chevron7Locked/kima-hub/issues/13))
- @TheChrisK - Metadata editor bug reporting ([#9](https://github.com/Chevron7Locked/kima-hub/issues/9))
- @lizar93 - Discovery playlist testing ([#34](https://github.com/Chevron7Locked/kima-hub/issues/34))
- @brokenglasszero - Mood tags feature verification ([#35](https://github.com/Chevron7Locked/kima-hub/issues/35))

And all users who reported bugs, tested fixes, and provided feedback!
