'use client';

import { describe, expect, it, vi } from 'vitest';

import { renderToStaticMarkup } from 'react-dom/server';

/**
 * The gate, rendered.
 *
 * `/voice` is a protected page, so no e2e spec can reach it without a session and
 * no route test can reach the component. Rendering it to static markup is the one
 * check available here, and it is enough for the question that matters: does a
 * deployment with no transcription provider still put a Record button on screen?
 *
 * It used to. Production has no `TRANSCRIBE_API_KEY`, so the button rendered, the
 * browser asked for microphone permission, and the recording came back 503. That
 * is the defect this asserts against.
 *
 * `useAccounts` is mocked because it is a react-query hook and there is no
 * provider in a static render. The accounts are not what is under test: the
 * recorder is rendered regardless of whether any account exists.
 */

vi.mock('@/hooks/queries', () => ({
  useAccounts: () => ({ data: [] }),
}));

vi.mock('@/components/ui', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

const { VoiceView } = await import('./voice-view');

const markup = (transcriptionEnabled: boolean) =>
  renderToStaticMarkup(<VoiceView transcriptionEnabled={transcriptionEnabled} />);

describe('VoiceView when transcription is not configured', () => {
  it('does not offer a record button', () => {
    const html = markup(false);

    expect(html).not.toContain('>Record<');
    expect(html).not.toContain('Record another');
  });

  it('says so, and says what still works', () => {
    /**
     * The wording matters as much as the absence of the button. The customer
     * cannot fix a missing API key, so the message blames the deployment and
     * points at the parts of the product that do work - otherwise a dead screen
     * reads as a broken account.
     */
    const html = markup(false);

    expect(html).toContain('Voice capture is not available yet');
    expect(html).toContain('Everything else works');
  });
});

describe('VoiceView when transcription is configured', () => {
  it('offers the recorder and shows no warning', () => {
    const html = markup(true);

    expect(html).toContain('>Record<');
    expect(html).not.toContain('Voice capture is not available yet');
  });

  it('defaults to enabled when the flag is omitted', () => {
    /**
     * The prop is optional so a caller that has not resolved the flag behaves as
     * it did before this change. Pinned because the opposite default would turn a
     * forgotten prop into a silently disabled feature.
     */
    const html = renderToStaticMarkup(<VoiceView />);

    expect(html).toContain('>Record<');
  });
});
