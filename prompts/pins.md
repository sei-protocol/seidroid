Before this review started, seidroid checked each added GitHub Actions SHA pin
in the diff against public github.com using `git ls-remote` (outside your
offline sandbox). Treat these results as verified facts:

{{results}}

A pin marked `verified` matches its named ref (or an advertised branch or tag
when no ref comment was given); do not claim you could not check it offline.
A pin marked `mismatch` or `missing-ref` is a blocker: its SHA does not match
the exact release tag its comment names, or that ref does not exist on
github.com — report it on the line where the pin is added. A pin marked
`moved` names a branch or floating major/minor tag that now points to a newer
commit; treat it as a non-blocking note, not a blocker. A pin marked
`unverified` could not be confirmed; do not call it verified or block solely
on the lookup failing.
