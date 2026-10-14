// Entry point of the single-file app (see build.js): embeds the page into the binary and opens the browser on start.
// `node server.js` stays the way to run it from source.
import html from './index.html' with { type: 'text' };

globalThis.__BOARD_HTML__ = html;
globalThis.__BOARD_OPEN__ = true;
require('./server.js');
