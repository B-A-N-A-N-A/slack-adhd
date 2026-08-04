require('dotenv').config();
const { App } = require('@slack/bolt');
const { spawn } = require('child_process');

// Initialize the Bolt App

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET
});

// Map to track active speech processes per user: userId -> { process, viewId }
const activeTTSProcesses = new Map();

/**
 * Helper: Generates the section block for the TTS modal
 */
function createTTSBlock(text, isPlaying) {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: text || "_No text available_"
      },
      accessory: {
        type: "button",
        text: {
          type: "plain_text",
          text: isPlaying ? "⏹️ Stop" : "🔊 Play",
          emoji: true
        },
        style: isPlaying ? "danger" : "primary",
        action_id: isPlaying ? "tts_stop_action" : "tts_play_action"
      }
    }
  ];
}

/**
 * Core Bionic Processor
 */

function processAndChunkSlackMessage(text) {
  // 1. Tokenize URLs, Emojis, and raw text
  const tokenRegex = /(<http[^>]+>|:[a-zA-Z0-9_+\-]+:|[^:<]+|[:<])/g;
  const tokens = text.match(tokenRegex) || [text];
  
  let allProcessedWords = [];

  // 2. Process text and apply inline Unicode bolding
  tokens.forEach(token => {
    // Skip formatting tokens
    if ((token.startsWith('<http') && token.endsWith('>')) || (token.startsWith(':') && token.endsWith(':'))) {
      allProcessedWords.push(token);
    } else {
      const words = token.split(/(\s+)/);
      words.forEach(word => {
        // Skip pure whitespace
        if (/^\s+$/.test(word) || word.length === 0) {
          allProcessedWords.push(word);
          return;
        }

        // Strip punctuation to calculate true length
        const cleanWord = word.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?"']/g, "");
        if (cleanWord.length === 0) {
          allProcessedWords.push(word);
          return;
        }

        // Calculate bolding weight based on your criteria
        const len = cleanWord.length;
        let boldCount = (len < 5) ? Math.min(2, len) : (len >= 5 && len < 11) ? 3 : Math.ceil(len * 0.4);

        const boldPart = word.slice(0, boldCount);
        const restPart = word.slice(boldCount);
        
        // Inline Unicode Conversion
        const visualBoldPart = boldPart.split('').map(char => {
          const code = char.charCodeAt(0);
          // Uppercase A-Z (ASCII 65-90) -> Mathematical Sans-Serif Bold
          if (code >= 65 && code <= 90) {
            return String.fromCodePoint(0x1D5D4 + (code - 65));
          }
          // Lowercase a-z (ASCII 97-122) -> Mathematical Sans-Serif Bold
          if (code >= 97 && code <= 122) {
            return String.fromCodePoint(0x1D5EE + (code - 97));
          }
          return char; // Return punctuation/numbers as-is
        }).join('');
        
        allProcessedWords.push(`${visualBoldPart}${restPart}`);
      });
    }
  });

  // 3. Chunk the processed words into arrays of max 3000 characters
  const chunks = [];
  let currentChunk = "";
  const LIMIT = 3000;

  allProcessedWords.forEach(word => {
    // Check if adding this word (and its formatting) exceeds the limit
    if ((currentChunk + word).length > LIMIT) {
      if (currentChunk.length > 0) {
        chunks.push(currentChunk);
        currentChunk = word; // Put the overflowing word entirely into the next chunk
      } else {
        chunks.push(word);
      }
    } else {
      currentChunk += word;
    }
  });

  // Push the final chunk
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}


/* ==========================================================================
   FEATURE 1: Focus Reading Shortcut (Modal Delivery)
   ========================================================================== */

app.shortcut('focus_reading_assistant', async ({ shortcut, ack, client }) => {
  try {
    await ack();
    const originalText = shortcut.message.text;
    const textChunks = processAndChunkSlackMessage(originalText);

    const textBlocks = textChunks.map(chunk => ({
      type: "section",
      text: { type: "mrkdwn", text: chunk }
    }));

    await client.views.open({
      trigger_id: shortcut.trigger_id,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Focus Reading Assistant" },
        close: { type: "plain_text", text: "Close" },
        blocks: [
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: "💡 *Tip:* Bolding anchors your eyes to glide through text faster." }]
          },
          { type: "divider" },
          ...textBlocks
        ]
      }
    });
  } catch (error) {
    console.error("Error:", error);
  }
});


/* ==========================================================================
   FEATURE 2: In-Modal Interactive Text-to-Speech
   ========================================================================== */

// 1. Shortcut Trigger: Opens Modal with Play Button
app.shortcut('tts_reader_shortcut', async ({ shortcut, ack, client }) => {
  try {
    await ack();

    const originalText = shortcut.message.text || "";
    const textToRead = originalText.replace(/(<http[^>]+>|:[a-zA-Z0-9_+\-]+:|[:<])/g, "");

    await client.views.open({
      trigger_id: shortcut.trigger_id,
      view: {
        type: "modal",
        callback_id: "tts_modal",
        notify_on_close: true, // Enables cleanup if user closes modal while audio plays
        private_metadata: textToRead,
        title: { type: "plain_text", text: "Text to Speech" },
        close: { type: "plain_text", text: "Close" },
        blocks: createTTSBlock(textToRead, false)
      }
    });
  } catch (error) {
    console.error("Error opening TTS modal:", error);
  }
});

// 2. Play Action: Spawns 'say' & updates button to Stop
app.action('tts_play_action', async ({ ack, body, client }) => {
  await ack();

  const userId = body.user.id;
  const viewId = body.view.id;
  const textToRead = body.view.private_metadata;

  if (!textToRead) return;

  // Kill existing speech process for this user if active
  if (activeTTSProcesses.has(userId)) {
    activeTTSProcesses.get(userId).process.kill();
    activeTTSProcesses.delete(userId);
  }

  // Update modal UI to show Stop button
  try {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        callback_id: "tts_modal",
        notify_on_close: true,
        private_metadata: textToRead,
        title: { type: "plain_text", text: "Text to Speech" },
        close: { type: "plain_text", text: "Close" },
        blocks: createTTSBlock(textToRead, true)
      }
    });
  } catch (err) {
    console.error("Error updating modal to Stop state:", err);
  }

  // Spawn macOS 'say' process directly to speaker output
  // Adding a single space ensures the OS never mistakes the text for a command flag
  const child = spawn('say', [` ${textToRead}`]);
  activeTTSProcesses.set(userId, { process: child, viewId });

  // Handle process completion naturally
  child.on('exit', async () => {
    activeTTSProcesses.delete(userId);

    // Reset button back to Play
    try {
      await client.views.update({
        view_id: viewId,
        view: {
          type: "modal",
          callback_id: "tts_modal",
          notify_on_close: true,
          private_metadata: textToRead,
          title: { type: "plain_text", text: "Text to Speech" },
          close: { type: "plain_text", text: "Close" },
          blocks: createTTSBlock(textToRead, false)
        }
      });
    } catch (err) {
      // Ignore if user already closed modal
    }
  });
});

// 3. Stop Action: Kills 'say' process & updates button to Play
app.action('tts_stop_action', async ({ ack, body, client }) => {
  await ack();

  const userId = body.user.id;
  const viewId = body.view.id;
  const textToRead = body.view.private_metadata;

  if (activeTTSProcesses.has(userId)) {
    activeTTSProcesses.get(userId).process.kill();
    activeTTSProcesses.delete(userId);
  }

  // Reset modal UI back to Play button
  try {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        callback_id: "tts_modal",
        notify_on_close: true,
        private_metadata: textToRead,
        title: { type: "plain_text", text: "Text to Speech" },
        close: { type: "plain_text", text: "Close" },
        blocks: createTTSBlock(textToRead, false)
      }
    });
  } catch (err) {
    console.error("Error updating modal to Play state:", err);
  }
});

// 4. Modal Closed Handler: Kills process if modal is dismissed during audio playback
app.view({ callback_id: 'tts_modal', type: 'view_closed' }, async ({ ack, body }) => {
  await ack();
  const userId = body.user.id;
  
  if (activeTTSProcesses.has(userId)) {
    activeTTSProcesses.get(userId).process.kill();
    activeTTSProcesses.delete(userId);
  }
});

// Start the app

(async () => {
  await app.start(process.env.PORT || 3000);
  console.log('⚡️ Focus Reading Slack App is running!');
})();
