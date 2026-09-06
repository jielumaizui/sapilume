import { SOURCE_IMPORT_FORMATS } from '@sapilume/core/control-center/sources-contract';
import { describe, expect, it } from 'vitest';
import { sourceImportDescription } from './FileImportPanel';

describe('file import format copy', () => {
  it.each(['zh', 'en'] as const)('derives every supported format from the canonical registry in %s', (locale) => {
    const description = sourceImportDescription(locale);
    for (const format of SOURCE_IMPORT_FORMATS) {
      expect(description).toContain(format.fileExtension.toUpperCase());
    }
  });

  it('states each parsed format semantic instead of describing every import as byte-preserving text', () => {
    const description = sourceImportDescription('en');
    expect(description).toContain('PDF — text-layer extraction by page');
    expect(description).toContain('DOCX — body-text extraction by paragraph');
    expect(description).toContain('XLSX — value extraction by sheet and cell');
    expect(description).toContain('PPTX — text extraction by slide and shape');
    expect(description).toContain('HTML — visible-text extraction by element');
    expect(description).toContain('Parsers never fetch external references');
  });
});
