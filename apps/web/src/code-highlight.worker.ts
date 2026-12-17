// Highlights a file for the code panel off the page's thread (highlighted-code.tsx), as OhMyGame's does: Prism answers
// a JSON message `{ language, code, immediateClose }` with the highlighted HTML. Only the grammars the panel offers
// are bundled (prismjs brings markup, CSS, C-like and JavaScript); GDScript is our own, for Godot projects.
import "prismjs";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-markdown.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-gdscript.js";
