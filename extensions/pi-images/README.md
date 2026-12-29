# pi-images

Every picture given to the model is held to 1024 px, 300 KiB base64 per image and 1 MiB per run. `../lib/images.ts` resizes attachments and tool results and checks the outgoing request. Other profiles can register just completed-run omission with `{ shrink: false }`. A picture that cannot be resized becomes a text note, never the original. Images from finished runs are left out of later requests.

The oversized provider-payload handling uses ImageMagick's `magick` on PATH; the registrar otherwise uses Pi's image helper. This is a source reference, not a guarantee that every provider accepts the resulting request.
