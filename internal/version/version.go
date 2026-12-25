package version

var (
	// Version is the semantic version injected at build time via -ldflags.
	Version = "0.1.1"
	// Commit is the git commit hash injected at build time.
	Commit = "dev"
	// BuildTime is the UTC RFC3339 build timestamp injected at build time.
	BuildTime = "unknown"
)
