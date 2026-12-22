Go {{goVersion}} is on `PATH` with this tree's module cache offline
(`GOPROXY=off`, `GOTOOLCHAIN=local`); if setup fails, bash will report it.
Because the Go build cache starts cold, a single `go build` or `go test` can
take 1-3 minutes; skip speculative `go build`, `go vet`, or `go test` runs when
reading the code suffices. When a specific finding truly needs execution to
settle, target only the single narrowest package and `-run` filter (never broad
`./...` suites).
