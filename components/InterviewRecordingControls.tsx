"use client";

import type { useInterviewRecording } from "@/lib/use-interview-recording";

type InterviewRecordingProps = {
  recording: ReturnType<typeof useInterviewRecording>;
  isInterviewer: boolean;
  peerId: string | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
};

export default function InterviewRecordingControls({
  recording, isInterviewer, peerId, localStream, remoteStream,
}: InterviewRecordingProps) {
  const { consent, finishing, hasDownload, message } = recording;
  if (!isInterviewer && !consent) return null;

  return (
    <section className="banner-message info" aria-label="Interview recording">
      {message && <p role="status">{message}</p>}
      {isInterviewer && !consent && !finishing && !hasDownload && (
        <>
          <button type="button" className="secondary-button compact"
            disabled={!peerId || !localStream || !remoteStream}
            onClick={() => peerId && recording.request(peerId)}>
            Request recording
          </button>
          <p className="muted">Record both cameras and microphones with the interviewee's consent. The file stays in this tab until you download it.</p>
        </>
      )}
      {consent?.phase === "requested" && !isInterviewer && (
        <>
          <p>The interviewer is asking to record both cameras and microphones and save a copy to their device. You can withdraw consent during the call.</p>
          <button type="button" className="secondary-button compact" onClick={() => recording.reply(true)}>
            Allow recording
          </button>{" "}
          <button type="button" className="secondary-button compact" onClick={() => recording.reply(false)}>
            Decline recording
          </button>
        </>
      )}
      {isInterviewer && consent?.phase === "requested" && (
        <>
          <p role="status">Waiting for the interviewee to allow recording.</p>
          <button type="button" className="secondary-button compact" onClick={() => recording.stop()}>
            Cancel recording request
          </button>
        </>
      )}
      {isInterviewer && consent?.phase === "approved" && (
        <>
          <p role="status">The interviewee allowed recording.</p>
          <button type="button" className="secondary-button compact" disabled={!localStream || !remoteStream}
            onClick={() => localStream && remoteStream && recording.start(localStream, remoteStream)}>
            Start recording
          </button>{" "}
          <button type="button" className="secondary-button compact" onClick={() => recording.stop()}>
            Cancel recording
          </button>
        </>
      )}
      {consent?.phase === "recording" && <p role="status"><strong>Recording in progress</strong></p>}
      {isInterviewer && consent?.phase === "recording" && (
        <button type="button" className="danger-button compact" onClick={() => recording.stop()}>
          Stop recording
        </button>
      )}
      {!isInterviewer && (consent?.phase === "approved" || consent?.phase === "recording") && (
        <>
          {consent.phase === "approved" && <p role="status">Recording approved. The interviewer can now start.</p>}
          <button type="button" className="secondary-button compact" onClick={() => recording.stop()}>
            Withdraw recording consent
          </button>
        </>
      )}
      {isInterviewer && finishing && <p role="status">Preparing the recording…</p>}
      {isInterviewer && hasDownload && (
        <button type="button" className="secondary-button compact" onClick={recording.downloadFile}>
          Download recording
        </button>
      )}
    </section>
  );
}
