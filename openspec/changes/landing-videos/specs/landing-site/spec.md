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
- **THEN** both posters show, every media URL starts with the base, and no explainer video file is fetched

#### Scenario: A reader watches the explainer
- **WHEN** the reader presses “Watch the video”
- **THEN** the explainer plays from the media base with sound and English captions shown, 720p below 1200 px and 1080p above

#### Scenario: The demo scrolls past
- **WHEN** the demo comes on screen and then leaves it
- **THEN** it plays muted while on screen and is paused once off it, unless the reader prefers reduced motion, in which case it waits for the play control

### Requirement: No sideways scrolling
ID LAND-011. At 1440 px and 390 px wide, with or without the video sections, the page SHALL NOT be wider than the viewport: no decoration may extend the document's scrollable width.

#### Scenario: Scrolling the whole page
- **WHEN** a reader scrolls from top to bottom at 1440 px or 390 px
- **THEN** the document's scroll width never exceeds the viewport width
