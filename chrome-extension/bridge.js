(() => {
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const { type, requestId, payload } = event.data;

    if (type === 'BAH_EXTENSION_PING') {
      window.postMessage(
        {
          type: 'BAH_EXTENSION_PONG',
          requestId,
          version: chrome.runtime.getManifest().version,
          capabilities: ['clipper', 'gemini-web-story', 'gemini-web-images', 'flow-video'],
        },
        '*'
      );
      return;
    }

    if (['BAH_GEMINI_STORY_START', 'BAH_GEMINI_IMAGES_START', 'BAH_FLOW_CLIP_START'].includes(type)) {
      const resultType = type.replace(/START$/, 'RESULT');
      chrome.runtime.sendMessage(
        { type, requestId, payload },
        (response) => {
          if (chrome.runtime.lastError || !response?.accepted) {
            window.postMessage(
              {
                type: resultType,
                requestId,
                ok: false,
                error:
                  chrome.runtime.lastError?.message ||
                  response?.error ||
                  'Extension could not start browser automation.',
              },
              '*'
            );
          }
        }
      );
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (
      msg &&
      (msg.type === 'BAH_GEMINI_STORY_PROGRESS' ||
        msg.type === 'BAH_GEMINI_STORY_RESULT' ||
        msg.type === 'BAH_GEMINI_IMAGES_PROGRESS' ||
        msg.type === 'BAH_GEMINI_IMAGES_RESULT' ||
        msg.type === 'BAH_FLOW_CLIP_PROGRESS' ||
        msg.type === 'BAH_FLOW_CLIP_RESULT')
    ) {
      window.postMessage(msg, '*');
    }
  });
})();
