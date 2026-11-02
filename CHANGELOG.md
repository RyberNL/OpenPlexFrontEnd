# Changelog

What changed in each version of OpenPlexFrontEnd. The running version is shown under **Settings → About** and at the bottom of the sidebar.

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
