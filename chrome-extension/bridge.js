(() => {
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const { type, requestId, payload } = event.data;

    if (type === 'BAH_EXTENSION_PING') {
      window.postMessage(
        {
          type: 'BAH_EXTENSION_PONG',
          requestId,
          version: '1.2.3',
          capabilities: ['clipper', 'gemini-web-story', 'gemini-web-images'],
        },
        '*'
      );
      return;
    }

    if (type === 'BAH_GEMINI_STORY_START' || type === 'BAH_GEMINI_IMAGES_START') {
      const resultType =
        type === 'BAH_GEMINI_IMAGES_START'
          ? 'BAH_GEMINI_IMAGES_RESULT'
          : 'BAH_GEMINI_STORY_RESULT';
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
                  'Extension could not start Gemini Web automation.',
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
        msg.type === 'BAH_GEMINI_IMAGES_RESULT')
    ) {
      window.postMessage(msg, '*');
    }
  });
})();
