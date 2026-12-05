const FRAME_RATE = 24;
const TILE_WIDTH = 480;
const HEIGHT = 360;
const MAX_RECORDING_BYTES = 256 * 1024 * 1024;

export interface RecordingHandle {
  stop: () => void;
  discard: () => void;
}

export interface RecordingResult {
  blob: Blob | null;
  limitReached: boolean;
}

export function canRecordInterview() {
  return typeof MediaRecorder !== "undefined" &&
    typeof AudioContext !== "undefined" &&
    typeof HTMLCanvasElement.prototype.captureStream === "function";
}

export function recordInterview(
  local: MediaStream,
  remote: MediaStream,
  onComplete: (result: RecordingResult) => void,
): RecordingHandle {
  const inputs = [local, remote].map((stream) => ({
    video: stream.getVideoTracks().find((track) => track.readyState === "live"),
    audio: stream.getAudioTracks().find((track) => track.readyState === "live"),
  }));
  const canvas = document.createElement("canvas");
  canvas.width = 2 * TILE_WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext("2d");
  if (!context || inputs.some(({ video, audio }) => !video || !audio)) {
    throw new Error("Both cameras and microphones must be connected to record.");
  }

  const mixer = new AudioContext();
  const destination = mixer.createMediaStreamDestination();
  const videos: HTMLVideoElement[] = [];
  const sourceTracks: MediaStreamTrack[] = [];
  const chunks: Blob[] = [];
  let output: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let timer: number | undefined;
  let limitReached = false;
  let discarded = false;
  let bytes = 0;

  function disposeSources() {
    window.clearInterval(timer);
    for (const video of videos) {
      video.pause();
      video.srcObject = null;
    }
    for (const track of sourceTracks) track.removeEventListener("ended", stop);
    output?.getTracks().forEach((track) => track.stop());
    if (mixer.state !== "closed") void mixer.close().catch(() => {});
  }

  function stop() {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    disposeSources();
  }

  try {
    for (const input of inputs) {
      const videoTrack = input.video!;
      const audioTrack = input.audio!;
      sourceTracks.push(videoTrack, audioTrack);
      videoTrack.addEventListener("ended", stop);
      audioTrack.addEventListener("ended", stop);

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = new MediaStream([videoTrack]);
      videos.push(video);
      void video.play().catch(() => {});

      const source = mixer.createMediaStreamSource(new MediaStream([audioTrack]));
      const gain = mixer.createGain();
      gain.gain.value = 0.5;
      source.connect(gain).connect(destination);
    }

    const draw = () => {
      context.fillStyle = "#15171c";
      context.fillRect(0, 0, canvas.width, HEIGHT);
      videos.forEach((video, index) => {
        if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
        const scale = Math.min(TILE_WIDTH / video.videoWidth, HEIGHT / video.videoHeight);
        const width = video.videoWidth * scale;
        const height = video.videoHeight * scale;
        context.drawImage(video, index * TILE_WIDTH + (TILE_WIDTH - width) / 2,
          (HEIGHT - height) / 2, width, height);
      });
    };
    draw();
    output = canvas.captureStream(FRAME_RATE);
    for (const track of destination.stream.getAudioTracks()) output.addTrack(track);
    const mimeType = ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
      .find((type) => MediaRecorder.isTypeSupported(type));
    const activeRecorder = new MediaRecorder(output, {
      mimeType,
      videoBitsPerSecond: 900_000,
      audioBitsPerSecond: 96_000,
    });
    recorder = activeRecorder;
    activeRecorder.ondataavailable = ({ data }) => {
      if (!data.size || discarded) return;
      chunks.push(data);
      bytes += data.size;
      if (bytes >= MAX_RECORDING_BYTES) {
        limitReached = true;
        stop();
      }
    };
    activeRecorder.onerror = () => {
      chunks.length = 0;
      if (recorder?.state !== "inactive") stop();
    };
    activeRecorder.onstop = () => {
      disposeSources();
      if (!discarded) {
        const type = activeRecorder.mimeType || chunks[0]?.type || "video/webm";
        onComplete({ blob: chunks.length ? new Blob(chunks, { type }) : null, limitReached });
      }
    };
    activeRecorder.start(1000);
    timer = window.setInterval(draw, 1000 / FRAME_RATE);
    if (mixer.state === "suspended") void mixer.resume().catch(stop);
  } catch (error) {
    discarded = true;
    stop();
    throw error;
  }

  return {
    stop,
    discard: () => {
      discarded = true;
      chunks.length = 0;
      stop();
    },
  };
}
