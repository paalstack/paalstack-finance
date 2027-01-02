'use client';

import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  HStack,
  Select,
  Text,
  TypographyMuted,
  TypographyP,
  TypographySmall,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useCallback, useMemo, useRef, useState } from 'react';

import { PageHeader } from '@/components/ui';
import { useAccounts } from '@/hooks/queries';
import { newIdempotencyKey } from '@/lib/utils/idempotency';
import { type VoiceExtraction } from '@/lib/voice/schema';
import { type ApiResponse } from '@/types';

/**
 * Voice capture.
 *
 * The whole product in one screen: speak, read back, confirm. Three states, and
 * the middle one is the point. `Record` sends audio to `/api/voice/transcribe`,
 * which returns a transcript and a guarded extraction but writes nothing.
 * `Record it` posts that same extraction back to `/api/voice/commit`, which
 * re-runs the guard before it records.
 *
 * Nothing here re-derives the guard's decision. The route decides write, ask or
 * reject, and this screen shows what it decided. A client that re-implemented
 * the check would be a second place for it to be wrong.
 */

type VoiceDestination = {
  accountId: string;
  accountName: string;
  accountCurrency: string;
  categoryId: string | null;
  categoryName: string | null;
};

type VoiceDecision =
  | { action: 'write'; warnings: string[] }
  | { action: 'ask'; question: string; reason: string }
  | { action: 'reject'; message: string; reason: string };

type ParseResult = {
  utterance: string;
  extraction: VoiceExtraction;
  destination: VoiceDestination | null;
  decision: VoiceDecision;
};

type TranscribePayload = {
  transcript: string;
  parsed: ParseResult | null;
};

type CommitPayload = {
  transaction: { id: string };
  warnings: string[];
  confirmation: string;
};

type Phase = 'idle' | 'recording' | 'transcribing' | 'review' | 'saving' | 'done';

const formatRupees = (amount: number | null, currency: string | null): string =>
  amount === null
    ? 'no amount'
    : new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: currency ?? 'INR',
        maximumFractionDigits: 2,
      }).format(amount);

/** Reads the envelope without assuming the body parsed as JSON at all. */
const readBody = async <T,>(response: Response): Promise<ApiResponse<T> | null> => {
  try {
    return (await response.json()) as ApiResponse<T>;
  } catch {
    return null;
  }
};

const errorMessage = (body: ApiResponse<unknown> | null, fallback: string): string =>
  body && !body.success ? body.error.message : fallback;

type VoiceViewProps = {
  /**
   * Whether this deployment can transcribe at all.
   *
   * Defaults to `true` so a caller that has not resolved the flag behaves as it
   * did before. The page passes the real answer, resolved server-side.
   */
  transcriptionEnabled?: boolean;
};

export const VoiceView = ({ transcriptionEnabled = true }: VoiceViewProps) => {
  const { data: accounts = [] } = useAccounts();

  const [phase, setPhase] = useState<Phase>('idle');
  const [transcript, setTranscript] = useState('');
  const [parsed, setParsed] = useState<ParseResult | null>(null);
  const [chosenAccountId, setChosenAccountId] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const idempotencyRef = useRef<string>(newIdempotencyKey());

  /**
   * The account to post to: the user's pick, or the default one.
   *
   * Derived during render rather than synced into state with an effect. The
   * default is the first account, which `useAccounts` already sorts by
   * `is_default`. Deriving means no cascading render, and no window where the
   * select shows nothing while the effect catches up.
   */
  const accountId = chosenAccountId || (accounts[0]?.id ?? '');

  const reset = useCallback(() => {
    setPhase('idle');
    setTranscript('');
    setParsed(null);
    setError(null);
    idempotencyRef.current = newIdempotencyKey();
  }, []);

  const sendAudio = useCallback(async (blob: Blob) => {
    setPhase('transcribing');
    setError(null);

    try {
      const response = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm' },
        body: blob,
      });

      const body = await readBody<TranscribePayload>(response);

      if (!response.ok || !body?.success) {
        setError(errorMessage(body, 'Could not transcribe that recording.'));
        setPhase('idle');
        return;
      }

      setTranscript(body.data.transcript);

      if (!body.data.transcript || !body.data.parsed) {
        setError('I did not catch that. Try again, a little closer to the microphone.');
        setPhase('idle');
        return;
      }

      setParsed(body.data.parsed);
      setPhase('review');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reach the server.');
      setPhase('idle');
    }
  }, []);

  const startRecording = useCallback(async () => {
    setError(null);

    /**
     * Belt and braces. The button is disabled when this is false, but the
     * permission prompt is the expensive part: asking for the microphone and
     * *then* failing means the customer has already been shown a browser dialog
     * granting a capability that does nothing.
     */
    if (!transcriptionEnabled) {
      setError('Voice capture is not available on this deployment yet.');
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot record audio. Try Chrome, Edge or Safari.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onstop = () => {
        // The microphone stays on until every track is stopped. A recorder that
        // is stopped but a stream that is not leaves the browser's recording
        // indicator lit, which reads as spyware to a user.
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size === 0) {
          setError('Nothing was recorded.');
          setPhase('idle');
          return;
        }
        void sendAudio(blob);
      };

      recorder.start();
      recorderRef.current = recorder;
      setPhase('recording');
    } catch (caught) {
      setError(
        caught instanceof Error
          ? `Microphone unavailable: ${caught.message}`
          : 'Microphone unavailable.'
      );
    }
  }, [sendAudio, transcriptionEnabled]);

  const stopRecording = useCallback(() => {
    recorderRef.current?.stop();
    recorderRef.current = null;
    setPhase('transcribing');
  }, []);

  const confirm = useCallback(async () => {
    if (!parsed || !accountId) return;
    setPhase('saving');
    setError(null);

    try {
      const response = await fetch('/api/voice/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          utterance: parsed.utterance,
          extraction: parsed.extraction,
          accountId,
          idempotencyKey: idempotencyRef.current,
        }),
      });

      const body = await readBody<CommitPayload>(response);

      if (!response.ok || !body?.success) {
        setError(errorMessage(body, 'Could not record that.'));
        setPhase('review');
        return;
      }

      toast.success(body.data.confirmation);
      setPhase('done');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reach the server.');
      setPhase('review');
    }
  }, [parsed, accountId]);

  const accountOptions = useMemo(
    () =>
      accounts.map((account) => ({
        label: `${account.name} (${account.currency})`,
        value: account.id,
      })),
    [accounts]
  );

  const extraction = parsed?.extraction;
  const decision = parsed?.decision;
  const isBusy = phase === 'transcribing' || phase === 'saving';

  const reviewTitle = useMemo(() => {
    if (!decision) return '';
    if (decision.action === 'write') return 'Ready to record';
    if (decision.action === 'ask') return 'I need one thing';
    return 'Not recorded';
  }, [decision]);

  /**
   * What fills the top card: the warning, the confirmation, or the recorder.
   *
   * Named rather than inlined because the three cases used to be a nested ternary
   * inside the JSX, which read as two questions jammed into one expression. The
   * order is the decision: a deployment that cannot transcribe shows the warning
   * whatever the phase is, because no phase is reachable in that state.
   *
   * The warning exists because production has no transcription provider, and the
   * recorder used to render anyway - the customer granted microphone permission
   * and then every recording answered 503. The wording blames the deployment, not
   * the customer, and points at the parts of the product that do work.
   */
  /**
   * What fills the top card: the warning, the confirmation, or the recorder.
   *
   * Three branches rather than a ternary chain, because the chain read as two
   * questions jammed into one expression and the linter was right to object. The
   * order is the decision: a deployment that cannot transcribe shows the warning
   * whatever the phase is, because no phase is reachable in that state.
   *
   * The warning exists because production has no transcription provider, and the
   * recorder used to render anyway - the customer granted microphone permission
   * and then every recording answered 503. The wording blames the deployment, not
   * the customer, and points at the parts of the product that do work.
   */
  const renderPrimaryPanel = () => {
    if (!transcriptionEnabled) {
      return (
        <Alert
          colorVariant="warning"
          title="Voice capture is not available yet"
          description="Speech to text is still being set up on this deployment. Everything else works: you can add transactions, accounts, budgets and reports by hand, and the assistant can answer questions about them."
        />
      );
    }

    if (phase === 'done') {
      return (
        <Card contentClassName="gap-4">
          <VStack className="items-start gap-2">
            <Badge className="bg-success-soft text-success-foreground">Recorded</Badge>
            <TypographyP>{transcript}</TypographyP>
          </VStack>
          <HStack className="gap-2">
            <Button onClick={reset}>Record another</Button>
          </HStack>
        </Card>
      );
    }

    return (
      <Card contentClassName="gap-4">
        <HStack className="gap-2">
          {phase === 'recording' ? (
            <Button onClick={stopRecording} className="bg-destructive text-destructive-foreground">
              Stop
            </Button>
          ) : (
            <Button onClick={() => void startRecording()} disabled={isBusy} isLoading={isBusy}>
              {phase === 'transcribing' ? 'Listening...' : 'Record'}
            </Button>
          )}
          {phase === 'review' && (
            <Button variant="outline" onClick={reset}>
              Discard
            </Button>
          )}
        </HStack>

        {phase === 'recording' && (
          <TypographyMuted>Recording. Say the amount, what it was for, and when.</TypographyMuted>
        )}

        {transcript && (
          <VStack className="items-start gap-1">
            <TypographySmall className="text-muted-foreground">You said</TypographySmall>
            <TypographyP>{transcript}</TypographyP>
          </VStack>
        )}
      </Card>
    );
  };

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        title="Voice"
        description="Say what you spent or received, in Tamil, English, or a mix of both"
      />

      <VStack className="max-w-2xl gap-4 p-6">
        {renderPrimaryPanel()}

        {error && (
          <Box className="border-destructive/50 bg-destructive-soft rounded-md border p-3">
            <Text className="text-destructive text-sm">{error}</Text>
          </Box>
        )}

        {parsed && decision && phase !== 'done' && (
          <Card header={{ title: reviewTitle }} contentClassName="gap-4">
            {decision.action === 'reject' && <TypographyMuted>{decision.message}</TypographyMuted>}

            {decision.action === 'ask' && (
              <VStack className="items-start gap-2">
                <TypographyP>{decision.question}</TypographyP>
                <TypographySmall className="text-muted-foreground">
                  Discard and say it again with that detail.
                </TypographySmall>
              </VStack>
            )}

            {decision.action === 'write' && extraction && (
              <>
                <VStack className="items-start gap-2">
                  <HStack className="flex-wrap gap-2">
                    <Badge>{extraction.type ?? 'unknown'}</Badge>
                    <Badge variant="outline">
                      {formatRupees(extraction.amount, extraction.currency)}
                    </Badge>
                    <Badge variant="outline">{extraction.date ?? 'today'}</Badge>
                    {parsed.destination?.categoryName && (
                      <Badge variant="outline">{parsed.destination.categoryName}</Badge>
                    )}
                  </HStack>

                  <TypographyP>
                    {extraction.item ?? extraction.merchant ?? 'No description given'}
                  </TypographyP>

                  <TypographySmall className="text-muted-foreground">
                    {extraction.normalised_text}
                  </TypographySmall>
                </VStack>

                <VStack className="items-start gap-1">
                  <TypographySmall className="text-muted-foreground">Account</TypographySmall>
                  <Select
                    value={accountId}
                    onValueChange={(value) => setChosenAccountId(value ?? '')}
                    options={accountOptions}
                    placeholder="Choose an account"
                    className="w-64"
                  />
                </VStack>

                {decision.warnings.length > 0 && (
                  <VStack className="items-start gap-1">
                    {decision.warnings.map((warning) => (
                      <TypographySmall key={warning} className="text-warning">
                        {warning}
                      </TypographySmall>
                    ))}
                  </VStack>
                )}

                <HStack className="gap-2">
                  <Button
                    onClick={() => void confirm()}
                    isLoading={phase === 'saving'}
                    disabled={!accountId}
                  >
                    Record it
                  </Button>
                  <Button variant="outline" onClick={reset} disabled={phase === 'saving'}>
                    Discard
                  </Button>
                </HStack>
              </>
            )}
          </Card>
        )}

        <TypographySmall className="text-muted-foreground">
          Amounts are read back before they are saved. A wrong number you can see is one you can
          fix.
        </TypographySmall>
      </VStack>
    </Box>
  );
};
