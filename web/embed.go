package web

import "embed"

// StaticFiles embeds all web console HTML/CSS/JS assets into the single Go binary.
//
//go:embed static/*
var StaticFiles embed.FS
