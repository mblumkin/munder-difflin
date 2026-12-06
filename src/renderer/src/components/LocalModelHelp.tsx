import { useTranslation } from 'react-i18next';

export function LocalModelHelp() {
  const { t } = useTranslation();
  return (
    <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-700)' }}>
      <details>
        <summary>{t('aiEngines.runOnOpenModels')}</summary>
        <p>{t('aiEngines.localSetup')}</p>
        <code>ollama pull &lt;model-tag&gt;</code>
        <p>Ollama · <code>http://localhost:11434/v1</code></p>
      </details>
      <details>
        <summary>{t('aiEngines.setUpMacMini')}</summary>
        <p>{t('aiEngines.macSetup')}</p>
        <code>ollama list</code>
      </details>
    </div>
  );
}
