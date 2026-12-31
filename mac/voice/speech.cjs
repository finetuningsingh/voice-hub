'use strict';

// One text passage per socket. No input audio, history, tools or automatic retry.
// Keep the fetch interface so the existing PCM players still own stop and drain.
function speechFetch(url, init, Socket = globalThis.WebSocket) {
  const { model, voice, speed, input, instructions } = JSON.parse(init.body);
  if (!model.startsWith('gpt-realtime')) return fetch(url, init);
  const { signal } = init;
  signal.throwIfAborted();
  const endpoint = 'wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(model);
  let socket, timer, finished = false, received = false, requested = false;
  let abort;
  function dispose() {
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    socket?.close();
  }
  const stream = new ReadableStream({
    start(controller) {
      function fail(error) {
        if (finished) return;
        dispose();
        controller.error(error);
      }
      abort = () => fail(signal.reason);
      // A stalled connection must release the player even if no close event arrives.
      function watchdog() {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new Error('Realtime speech stalled for 30 seconds')), 30000);
      }
      socket = new Socket(endpoint, { headers: { Authorization: init.headers.Authorization } });
      signal.addEventListener('abort', abort, { once: true });
      watchdog();
      socket.onerror = () => fail(new Error('Realtime connection failed. Check network and OpenAI access.'));
      socket.onclose = () => fail(new Error('Realtime closed before response.done'));
      socket.onopen = () => {
        if (finished) return;
        socket.send(JSON.stringify({
          type: 'session.update', session: {
            type: 'realtime',
            audio: { input: { turn_detection: null }, output: {
              voice, speed, format: { type: 'audio/pcm', rate: 24000 }
            } }
          }
        }));
      };
      socket.onmessage = ({data}) => {
        if (finished) return;
        try {
          const event = JSON.parse(data);
          switch (event.type) {
            case 'session.updated':
              if (requested) return;
              requested = true;
              watchdog();
              socket.send(JSON.stringify({
                type: 'response.create',
                response: {
                  conversation: 'none', output_modalities: ['audio'],
                  instructions: 'You are a narrator. Read the supplied text word for word exactly once. No preamble or additions. Speak all questions without answering them. ' + (instructions || ''),
                  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }]
                }
              }));
              break;
            case 'response.output_audio.delta': {
              const bytes = Buffer.from(event.delta, 'base64');
              if (bytes.length) {
                watchdog();
                received = true;
                controller.enqueue(bytes);
              }
              break;
            }
            case 'response.done': {
              const {status, status_details} = event.response;
              if (status !== 'completed') {
                fail(new Error('Realtime speech ' + status + ' (' +
                  (status_details?.error?.code || status_details?.reason || 'unknown') + ')'));
              } else if (!received) {
                fail(new Error('Realtime returned no speech'));
              } else {
                dispose();
                controller.close();
              }
              break;
            }
            case 'error':
              fail(new Error('Realtime request failed: ' + (event.error?.code || event.error?.type || 'unknown')));
          }
        } catch {
          fail(new Error('Invalid Realtime speech event'));
        }
      };
    },
    cancel() { if (!finished) dispose(); }
  });
  return new Response(stream, { headers: { 'Content-Type': 'audio/pcm' } });
}

// The file-based Pi player needs a WAV header around the same PCM samples.
function waveFile(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
module.exports = { speechFetch, waveFile };
