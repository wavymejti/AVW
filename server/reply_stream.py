"""Incremental reader for the model's JSON reply {"mood", "reaction", "text"}.

The model streams the JSON a few characters at a time. Structured outputs keep the schema's key
order, so mood and reaction arrive first and the face can change before speech starts. The text
value is decoded as it arrives and cut into sentences, so TTS can start on the first sentence
while the model is still writing the rest.
"""
import json
import re

_FIELD = {name: re.compile(rf'"{name}"\s*:\s*"([a-z_]+)"') for name in ("mood", "reaction")}
_TEXT_START = re.compile(r'"text"\s*:\s*"')
# Sentence end: punctuation, optional closing quote/bracket, then whitespace.
_SENTENCE_END = re.compile(r'[.!?]+["\')\]]*\s+')


class ReplyParser:
    def __init__(self) -> None:
        self._raw = ""
        self._sent: set[str] = set()
        self._pos: int | None = None  # index in _raw of the next undecoded text character
        self._text = ""  # decoded text not yet emitted as a sentence
        self.full_text = ""
        self.text_done = False

    def feed(self, chunk: str) -> list[dict]:
        """Adds a chunk of the model's output; returns events ready to send."""
        self._raw += chunk
        events: list[dict] = []
        for name, pattern in _FIELD.items():
            if name not in self._sent and (m := pattern.search(self._raw)):
                self._sent.add(name)
                events.append({"type": name, name: m.group(1)})
        if self._pos is None and (m := _TEXT_START.search(self._raw)):
            self._pos = m.end()
        if self._pos is not None and not self.text_done:
            self._decode()
            events += self._sentences(final=self.text_done)
        return events

    def finish(self) -> list[dict]:
        """Flushes whatever text is left when the stream ends early."""
        return self._sentences(final=True)

    def _decode(self) -> None:
        raw, i = self._raw, self._pos
        while i < len(raw):
            c = raw[i]
            if c == '"':
                self.text_done = True
                i += 1
                break
            if c != "\\":
                self._add(c)
                i += 1
                continue
            # Escape sequence: wait until it is complete.
            if i + 1 >= len(raw):
                break
            length = 6 if raw[i + 1] == "u" else 2
            # A high surrogate (\ud800-\udbff) needs its low pair before it can be decoded.
            if length == 6 and raw[i + 2 : i + 4].lower() in ("d8", "d9", "da", "db"):
                length = 12
            if i + length > len(raw):
                break
            self._add(json.loads('"' + raw[i : i + length] + '"'))
            i += length
        self._pos = i

    def _add(self, s: str) -> None:
        self._text += s
        self.full_text += s

    def _sentences(self, final: bool) -> list[dict]:
        events = []
        while m := _SENTENCE_END.search(self._text):
            sentence = self._text[: m.end()].strip()
            self._text = self._text[m.end() :]
            if sentence:
                events.append({"type": "sentence", "text": sentence})
        if final and self._text.strip():
            events.append({"type": "sentence", "text": self._text.strip()})
            self._text = ""
        return events
