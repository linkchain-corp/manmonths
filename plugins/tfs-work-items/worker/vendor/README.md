# HTML to Markdown

`turndown.cjs` bundles Turndown 7.2.2 and @mixmark-io/domino 2.3.0 for Node workers.
Sources: https://github.com/mixmark-io/turndown and https://github.com/mixmark-io/domino.
Licenses are included beside the bundle. No install or network access is required at runtime.

Build in a temporary directory with npm (scripts disabled):

    npm install --ignore-scripts --no-audit --no-fund turndown@7.2.2 @mixmark-io/domino@2.3.0 esbuild@0.27.1
    esbuild node_modules/turndown/lib/turndown.cjs.js --bundle --platform=node --format=cjs --minify --legal-comments=none --outfile=turndown.cjs
