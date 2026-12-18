const providers = {
  openai: { name: 'OpenAI (ChatGPT)', model: 'gpt-6.2-sol' },
  claude: { name: 'Claude (Anthropic)', model: 'claude-sonnet-5-5' },
  gemini: { name: 'Gemini (Google)', model: 'gemini-4-neon' }
};

const createConversation = () => [];

export function initializeAiPanel(showMessage) {
  const panel = document.getElementById('ai-panel');
  const layout = document.querySelector('.layout');
  const activityButton = document.getElementById('activity-ai');
  const providerSelect = document.getElementById('ai-provider');
  const messagesElement = document.getElementById('ai-chat-messages');
  const promptInput = document.getElementById('ai-prompt');
  const sendButton = document.getElementById('ai-send');
  const newChatButton = document.getElementById('ai-new-chat');
  const chatForm = document.getElementById('ai-chat-form');
  const keysDialog = document.getElementById('ai-keys-dialog');
  const infoDialogs = {
    'api-guide': document.getElementById('ai-api-guide-dialog'),
    comparison: document.getElementById('ai-comparison-dialog')
  };
  const conversations = new Map(Object.keys(providers).map((provider) => [provider, createConversation()]));
  let keyStatuses = { openai: false, claude: false, gemini: false };
  let sending = false;

  function currentProvider() {
    return providerSelect.value;
  }

  function renderConversation() {
    const provider = currentProvider();
    const messages = conversations.get(provider);
    messagesElement.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'ai-empty';
      empty.textContent = keyStatuses[provider]
        ? `Prêt à discuter avec ${providers[provider].name}.`
        : `Ajoute une clé API pour ${providers[provider].name} afin de commencer.`;
      messagesElement.append(empty);
    } else {
      messages.forEach(({ role, content }) => {
        const message = document.createElement('div');
        message.className = `ai-message ai-message-${role}`;
        const label = document.createElement('span');
        label.className = 'ai-message-label';
        label.textContent = role === 'user' ? 'Vous' : providers[provider].name;
        const text = document.createElement('div');
        text.textContent = content;
        message.append(label, text);
        messagesElement.append(message);
      });
    }
    if (sending) {
      const pending = document.createElement('div');
      pending.className = 'ai-message ai-message-assistant';
      pending.setAttribute('aria-label', 'Réponse en cours');
      pending.textContent = 'Réponse en cours…';
      messagesElement.append(pending);
    }
    messagesElement.scrollTop = messagesElement.scrollHeight;
  }

  function renderKeyStatuses() {
    const provider = currentProvider();
    const status = document.getElementById('ai-provider-status');
    status.textContent = `${keyStatuses[provider] ? 'Clé API chiffrée enregistrée' : 'Aucune clé API enregistrée'} · ${providers[provider].model}`;
    document.querySelectorAll('[data-ai-remove]').forEach((button) => {
      button.disabled = !keyStatuses[button.dataset.aiRemove];
    });
    renderConversation();
  }

  async function refreshKeyStatuses() {
    if (!window.nexFiles?.getAiKeyStatus) return;
    try {
      keyStatuses = await window.nexFiles.getAiKeyStatus();
      Object.keys(providers).forEach((provider) => {
        const status = document.getElementById(`ai-key-status-${provider}`);
        status.textContent = keyStatuses[provider] ? 'Clé enregistrée et chiffrée sur cet ordinateur.' : 'Aucune clé enregistrée.';
      });
      renderKeyStatuses();
    } catch (error) {
      showMessage(`Impossible de vérifier les clés API : ${error.message}`, true);
    }
  }

  function openKeysDialog() {
    if (!keysDialog.open) keysDialog.showModal();
  }

  function togglePanel(open) {
    panel.hidden = !open;
    layout.classList.toggle('has-ai-panel', open);
    activityButton.setAttribute('aria-pressed', String(open));
    activityButton.setAttribute('aria-label', open ? 'Fermer l’assistant IA' : 'Ouvrir l’assistant IA');
    activityButton.title = open ? 'Fermer l’assistant IA' : 'Assistant IA';
    if (open) {
      refreshKeyStatuses();
      promptInput.focus();
    }
  }

  function trimConversation(conversation) {
    while (conversation.length > 40) conversation.shift();
    if (conversation[0]?.role === 'assistant') conversation.shift();
  }

  async function sendMessage() {
    const text = promptInput.value.trim();
    if (!text || sending) return;
    if (!window.nexFiles?.sendAiMessage) {
      showMessage('L’assistant IA est disponible dans l’application Windows NEX CODE.', true);
      return;
    }
    const provider = currentProvider();
    if (!keyStatuses[provider]) {
      showMessage(`Ajoute une clé API pour ${providers[provider].name} avant d’envoyer un message.`, true);
      openKeysDialog();
      return;
    }

    const conversation = conversations.get(provider);
    conversation.push({ role: 'user', content: text });
    trimConversation(conversation);
    let messages = conversation.slice(-12);
    if (messages[0]?.role === 'assistant') messages = messages.slice(1);
    promptInput.value = '';
    sending = true;
    providerSelect.disabled = true;
    sendButton.disabled = true;
    newChatButton.disabled = true;
    renderConversation();

    try {
      const response = await window.nexFiles.sendAiMessage({ provider, messages });
      if (!response || typeof response.text !== 'string' || !response.text.trim()) {
        throw new Error('Le fournisseur n’a retourné aucune réponse exploitable.');
      }
      conversation.push({ role: 'assistant', content: response.text });
      trimConversation(conversation);
    } catch (error) {
      if (conversation[conversation.length - 1]?.role === 'user') conversation.pop();
      promptInput.value = text;
      showMessage(`Erreur de l’assistant IA : ${error.message}`, true);
    } finally {
      sending = false;
      providerSelect.disabled = false;
      sendButton.disabled = false;
      newChatButton.disabled = false;
      renderKeyStatuses();
      promptInput.focus();
    }
  }

  activityButton.addEventListener('click', () => togglePanel(panel.hidden));
  document.getElementById('ai-close').addEventListener('click', () => togglePanel(false));
  document.getElementById('ai-new-chat').addEventListener('click', () => {
    conversations.set(currentProvider(), createConversation());
    renderConversation();
  });
  document.getElementById('ai-manage-keys').addEventListener('click', openKeysDialog);
  providerSelect.addEventListener('change', renderKeyStatuses);
  chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });
  promptInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      chatForm.requestSubmit();
    }
  });

  document.querySelectorAll('[data-ai-save]').forEach((button) => {
    button.addEventListener('click', async () => {
      const provider = button.dataset.aiSave;
      const input = document.getElementById(`ai-key-${provider}`);
      const key = input.value.trim();
      if (!key) {
        showMessage('Colle une clé API avant de l’enregistrer.', true);
        input.focus();
        return;
      }
      if (!window.nexFiles?.saveAiKey) {
        showMessage('Le stockage sécurisé est disponible dans l’application Windows NEX CODE.', true);
        return;
      }
      button.disabled = true;
      try {
        keyStatuses = await window.nexFiles.saveAiKey({ provider, key });
        input.value = '';
        document.getElementById(`ai-key-status-${provider}`).textContent = 'Clé enregistrée et chiffrée sur cet ordinateur.';
        renderKeyStatuses();
        showMessage(`Clé API ${providers[provider].name} enregistrée de manière chiffrée.`);
      } catch (error) {
        showMessage(`Impossible d’enregistrer la clé API : ${error.message}`, true);
      } finally {
        button.disabled = false;
      }
    });
  });

  document.querySelectorAll('[data-ai-remove]').forEach((button) => {
    button.addEventListener('click', async () => {
      const provider = button.dataset.aiRemove;
      if (!keyStatuses[provider] || !window.nexFiles?.removeAiKey) return;
      if (!window.confirm(`Supprimer la clé API enregistrée pour ${providers[provider].name} ?`)) return;
      button.disabled = true;
      try {
        keyStatuses = await window.nexFiles.removeAiKey(provider);
        document.getElementById(`ai-key-${provider}`).value = '';
        document.getElementById(`ai-key-status-${provider}`).textContent = 'Aucune clé enregistrée.';
        renderKeyStatuses();
        showMessage(`Clé API ${providers[provider].name} supprimée.`);
      } catch (error) {
        showMessage(`Impossible de supprimer la clé API : ${error.message}`, true);
      } finally {
        button.disabled = !keyStatuses[provider];
      }
    });
  });

  const closeKeysDialog = () => keysDialog.close();
  document.getElementById('ai-keys-close').addEventListener('click', closeKeysDialog);
  document.getElementById('ai-keys-done').addEventListener('click', closeKeysDialog);
  document.getElementById('ai-keys-form').addEventListener('submit', (event) => event.preventDefault());
  keysDialog.addEventListener('close', () => {
    document.querySelectorAll('[data-ai-provider] input[type="password"]').forEach((input) => {
      input.value = '';
    });
  });
  document.querySelectorAll('[data-ai-info-open]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialog = infoDialogs[button.dataset.aiInfoOpen];
      if (dialog && !dialog.open) dialog.showModal();
    });
  });
  document.querySelectorAll('[data-ai-info-close]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog').close());
  });
  Object.values(infoDialogs).forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  });
  document.addEventListener('click', async (event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[data-external-url]');
    if (!link) return;
    event.preventDefault();
    if (!window.nexFiles?.openExternal) return;
    try {
      await window.nexFiles.openExternal(link.href);
    } catch (error) {
      showMessage(`Impossible d’ouvrir ce lien : ${error.message}`, true);
    }
  });

  renderKeyStatuses();
  refreshKeyStatuses();
}
