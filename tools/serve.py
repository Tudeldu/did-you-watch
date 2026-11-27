"""Local dev server: python tools/serve.py [port]

Same as `python -m http.server`, but forces correct MIME types — on Windows the registry
often maps .js to text/plain, which browsers refuse for ES modules. (GitHub Pages is fine.)
"""
import http.server, os, sys

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".html": "text/html"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")  # always serve fresh files while developing
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
print(f"serving on http://localhost:{port}")
http.server.ThreadingHTTPServer(("", port), Handler).serve_forever()
