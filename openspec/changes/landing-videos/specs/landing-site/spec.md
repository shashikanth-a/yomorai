# Spec Delta

## ADDED Requirements

### Requirement: Videos from one configured media host
ID LAND-010. The page SHALL offer two videos after the hero, a narrated explainer and a recorded review run, whose files are not in the repository. Every media URL SHALL derive from one build-time base, `PUBLIC_MEDIA_BASE`; without it the page SHALL render no video section. Nothing SHALL play before it is asked for, except the muted demo loop while on screen. The only other origin the page contacts SHALL be the media base's, without cookies.

#### Scenario: A build without a media host
- **WHEN** the site is built without `PUBLIC_MEDIA_BASE`
- **THEN** the page has no video element and no video section, and the hero is followed by the first chapter

#### Scenario: A mistyped media base
- **WHEN** `PUBLIC_MEDIA_BASE` is neither an http(s) URL nor a path from the site root
- **THEN** the build fails

#### Scenario: The page loads with a media host
- **WHEN** a reader opens the page
- **THEN** both posters show, every media URL starts with the base, and no video or caption file is fetched until the reader presses play or the demo nears the screen

#### Scenario: A reader watches the explainer
- **WHEN** the reader presses “Watch the video”
- **THEN** the explainer plays from the media base with sound and English captions shown, 720p below 1200 px and 1080p above

#### Scenario: A reader who saves data or prefers reduced motion
- **WHEN** the demo comes on screen for a reader with Save-Data on or `prefers-reduced-motion: reduce`
- **THEN** none of its files is fetched and it shows its poster and a play control until the reader presses it

#### Scenario: A narrow screen
- **WHEN** the page is read at 390 px and both videos are played
- **THEN** only the 720p encodes are requested, chosen by the page's script rather than by `media` on `<source>`; without script the one `<source>` is the 720p encode

#### Scenario: The demo scrolls past
- **WHEN** the demo comes on screen and then leaves it
- **THEN** it plays muted while on screen and is paused once off it, unless the reader prefers reduced motion, in which case it waits for the play control

### Requirement: A video that cannot be loaded
ID LAND-012. When a video file cannot be played (missing, refused over CORS, or undecodable), the page SHALL drop it so the poster shows again, SHALL say in visible text that the video is unavailable with a link to the file, and SHALL leave no control that appears to play it. A narrated cut that fails SHALL return the demo to its silent loop. Focus SHALL never be left on a control that was hidden or disabled.

#### Scenario: The explainer's file is missing
- **WHEN** the reader presses “Watch the video” and the host answers 404
- **THEN** the poster stays, “Video unavailable right now” and a link to the file appear and take the focus, the play control and chapter buttons stand down

#### Scenario: The demo loop is refused over CORS
- **WHEN** the demo nears the screen and its loop is served without CORS
- **THEN** the poster stays, the line and link appear, and the demo's controls are disabled; scrolling back does not re-arm it

#### Scenario: The narrated cut is missing
- **WHEN** the reader presses “Watch with sound” and the narrated file answers 404
- **THEN** the demo returns to its muted loop, the sound control reads “Watch with sound” and is disabled, and the line links the narrated file

### Requirement: No sideways scrolling
ID LAND-011. At 1440 px and 390 px wide, with or without the video sections, the page SHALL NOT be wider than the viewport: no decoration may extend the document's scrollable width.

#### Scenario: Scrolling the whole page
- **WHEN** a reader scrolls from top to bottom at 1440 px or 390 px
- **THEN** the document's scroll width never exceeds the viewport width
