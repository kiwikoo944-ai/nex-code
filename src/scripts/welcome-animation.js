const codeLines = [
  { text: '<!doctype html>', kind: 'tag' },
  { text: '<html lang="fr">', kind: 'tag' },
  { text: '  <head>', kind: 'tag' },
  { text: '    <title>NEX CODE</title>', kind: 'content' },
  { text: '  </head>', kind: 'tag' },
  { text: '  <body>', kind: 'tag' },
  { text: '    <h1>Bienvenue dans NEX CODE</h1>', kind: 'heading' },
  { text: '    <p>Un éditeur simple et rapide</p>', kind: 'content' },
  { text: '  </body>', kind: 'tag' },
  { text: '</html>', kind: 'tag' }
];

export function initializeWelcomeAnimation() {
  const linesList = document.getElementById('welcome-code-lines');
  if (!linesList) return;

  const renderedLines = codeLines.map(({ text, kind }) => {
    const line = document.createElement('li');
    line.className = `welcome-code-line welcome-code-${kind}`;
    const code = document.createElement('code');
    const typedText = document.createTextNode('');
    const cursor = document.createElement('span');
    cursor.className = 'welcome-code-cursor';
    cursor.hidden = true;
    code.append(typedText, cursor);
    line.append(code);
    linesList.append(line);
    return { text, typedText, cursor };
  });

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    renderedLines.forEach(({ text, typedText }) => {
      typedText.data = text;
    });
    renderedLines[renderedLines.length - 1].cursor.hidden = false;
    return;
  }

  async function typeCode() {
    for (const line of renderedLines) {
      line.cursor.hidden = false;
      for (let index = 0; index < line.text.length; index += 1) {
        line.typedText.data = line.text.slice(0, index + 1);
        await new Promise((resolve) => setTimeout(resolve, 23));
      }
      line.cursor.hidden = true;
    }
    renderedLines[renderedLines.length - 1].cursor.hidden = false;
  }

  typeCode();
}
