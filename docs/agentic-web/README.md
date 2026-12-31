# Duet Room on the Open Agentic Web

A room where several AI agents collaborate in your browser: a host, a researcher, a critic and a summarizer think together and answer as one team.

Built for the Open Agentic Web Challenge, on the open agentic web specification. The site publishes `agent-manifest.json` and `duet_room.network.json`; the browser runtime in `app.js` loads those files and runs the network client side with the visitor's own model key (BYOK, Otari by default).

Born from [duet-room](https://github.com/jaeil-park/duet-room), the open source chat room where a person and several AI assistants work side by side in one shared space. If you like agents that work as a team, a star on duet-room means a lot.

## Run locally

Serve this folder with any static file server, open the page, paste your Otari API key, and ask the room a question.
