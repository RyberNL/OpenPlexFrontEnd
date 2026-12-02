# Changelog

What changed in each version of OpenPlexFrontEnd. The running version is shown under **Settings → About** and at the bottom of the sidebar.

## [0.8.1] - 2026-12-02

### Changed

- On phones, the search field on Home floats over the top of the featured picture instead of taking a strip of its own above it, and the search field looks the same on Home, the libraries and the search page.

### Fixed

- Subtitles of Plex movies and episodes could run seconds ahead of the speech, by a different amount each time you resumed, sought or switched tracks, and could appear only after a while. Embedded text subtitles now come inside the video stream, and the browser times them against the picture itself; styled (ASS/SSA) and PGS subtitles are lined up with where the picture really starts. Lines that the server is still converting arrive as they are ready instead of up to ten seconds later.

## [0.8.0] - 2026-11-03

### Added

- Details pages have a **Back** button, and a panel with the release date, genres, director, writers, studio, and the file's video, audio languages and subtitle languages.
- IPTV movies and series get their **release dates, cast (with photos and roles), director, writers, studio and tagline from TMDB** (with a TMDB key). The release date also sorts the IPTV libraries (**Release date**) and fills in the year where the provider's name has none. Titles matched before are given their dates in the background.
- An IPTV title's page shows its category, and its quality, audio and subtitle tracks. The file is read when the page is opened while the provider connection is free, and what was found is kept, so playing it later also starts sooner.
- When the IPTV provider offers the **same film more than once**, each copy is labelled with its category (for example _NL ▎HBO MAX_), and with its quality (_1080p_, _4K HEVC_) once its file has been read. Each night after the catalogue refresh, the app reads the files of such films while nobody is watching, until 07:00.

### Fixed

- Subtitles of IPTV movies and episodes could appear seconds too early (or seem not to appear at all) after resuming, seeking or turning subtitles on. A copied picture can only start at a keyframe, often several seconds before the point asked for; the player now knows where the picture really starts, so subtitles (and the position shown) match it, and it still starts at the right moment.

## [0.7.1] - 2026-11-03

### Fixed

- Loading many IPTV categories at once (after a restart) could make the provider turn requests away, leaving the IPTV libraries empty. The app now asks the provider at most two things at a time and tries again after a pause when it is turned away.

## [0.7.0] - 2026-11-03

### Changed

- IPTV Films and IPTV Series open much faster: the provider's lists, categories and title details are kept on the server and refreshed every night (around 04:00), instead of being asked from the provider on each visit. Details of a title are refreshed in the background when they are a week old (series: half a day, for new episodes).

### Added

- When the same title comes from both Plex and the IPTV provider (in search, or under Continue Watching), each shows a small **Plex** or **IPTV** label.

### Fixed

- The IMDb jobs could stop running after a run that had nothing to do, until the app restarted (for example, saving a TMDB key then matched nothing).

## [0.6.0] - 2026-11-02

### Added

- **IMDb ratings** on posters (a small IMDb badge), on details pages, and as an **IMDb rating** sort in every library. Plex titles get theirs from IMDb's daily ratings file, by the IMDb id Plex knows. IPTV movies and series are matched to IMDb through TMDB, which needs a free TMDB API key under Admin → IPTV; matching runs in the background.
- **Sort direction**: every library sort can go either way (A → Z or Z → A, newest or oldest first, high → low or low → high).

## [0.5.0] - 2026-11-02

### Added

- IPTV movies and episodes remember where you stopped: their details offer **Resume**, and they show under **Continue Watching** on Home with your Plex titles. Past 90% they count as watched, with the usual watched marks and an Unwatched filter for IPTV Films. Movies, seasons and whole shows can be marked watched or unwatched, and a show offers the next episode to watch. Progress is kept per user, by the app.

### Fixed

- Watch again rows in search and in Live TV cut long programme descriptions to two lines (they showed in full).
- A title listed in several of the chosen IPTV categories now shows under each of them in the category filter.
- Encoding on Intel GPUs whose driver supports only constant-quality encoding.

## [0.4.0] - 2026-11-02

### Added

- **Watch again**: when Live TV comes from an IPTV provider with catch-up (Xtream Codes, through Threadfin), recorded programmes of the last few days can be watched. A Watch again tab in Live TV lists them per channel and day, and search finds them. Playback starts within seconds and can seek, pause, cast to a Chromecast and use AirPlay. Set up with `docker-compose.threadfin.yml` (see the operations guide).
- **IPTV movies and series**: the IPTV provider's movies and series, in the categories an admin picks under Admin → IPTV, appear as the IPTV Films and IPTV Series libraries, with details, seasons and episodes, and in search. They play in the regular player: H.264 as it is, older video converted (on an Intel GPU with `docker-compose.vaapi.yml`), with the file's text subtitles. On phones they share one IPTV tab.

## [0.3.2] - 2026-10-27

### Fixed

- On iPhones with a notch or Dynamic Island, the search bar and the top of other pages sat under it; pages now start below it.

## [0.3.1] - 2026-10-27

### Changed

- The search bar searches as you type: the first letter opens the search results, and typing carries on there.

## [0.3.0] - 2026-10-27

### Changed

- On phones, each library (such as Films and TV series) is a tab of its own in the bottom bar, instead of a Libraries tab. With more than three libraries, the Libraries tab stays.
- Search is a search bar at the top of Home and of each library, instead of a menu item.
- The Playlists menu item is gone.
- Rows that mix shows and episodes, such as Recently Added TV, show every item as a poster of the same size: an episode shows its show's poster.

### Fixed

- Subtitles of a converted stream could show a half-received line next to the complete one. The player now only uses subtitle lines that have arrived in full.

## [0.2.1] - 2026-10-27

### Fixed

- Live TV still stopped after a few minutes with "The stream was interrupted". Renewing the tuner turned out not to help: Plex keeps a channel tuned only while progress reports arrive under the same session that tuned it. The app now tunes under the playback's own session, so its regular reports keep the channel going. A channel cast to a Chromecast keeps going the same way after the page that cast it is closed.

## [0.2.0] - 2026-10-24

### Added

- Casting: **AirPlay** from Safari (iPhone, iPad, Mac) and **Chromecast** from Chrome (computer, Android), for movies, episodes and Live TV channels.
- **Picture in picture** in the Live TV player too, with automatic picture in picture when leaving the page where the browser supports it.
- Lock screen, notification and headset controls for what's playing.
- A message when picture in picture can't start, such as in an iPhone Home Screen app, where iOS doesn't allow it.
- The version under **Settings → About** and in the sidebar, with this changelog.

### Changed

- Safari plays streams with its own player instead of hls.js, which AirPlay needs.

### Fixed

- Live TV stopped after about four minutes with "The stream was interrupted": the app now renews the tuner while a channel plays.
- After a Live TV stream error, the player kept reporting to Plex and held on to the tuner; it now frees the tuner, so **Try again** tunes cleanly.
- On iPhones in portrait, the player's back button sat under the status bar; the player's controls now stay clear of the notch and the home indicator.

## [0.1.0] - 2026-10-23

- First public release: browsing, playback with subtitles and skipping, Live TV, local accounts with passkeys and authenticator apps, and an admin area.
