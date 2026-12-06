# claude-anruf

Claude ruft dich an: Twilio ConversationRelay + KI, läuft auf Render.

KI: Claude (`ANTHROPIC_API_KEY`, Guthaben nötig) oder gratis über Groq (`GROQ_API_KEY`, Free Tier). Sind beide gesetzt, wird Claude genommen; mit `KI=groq` erzwingst du Groq.

- Build Command: `npm install`
- Start Command: `npm start`
- Einstellungen (Schlüssel, Nummern, Geheimwort) nur als Environment Variables bei Render eintragen, nie in den Code.
- Anruf-Link: `https://DEINNAME.onrender.com/anrufen?key=GEHEIMWORT`
