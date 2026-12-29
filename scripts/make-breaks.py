"""Records the host's lines between songs, from breaks.json, with the open Kokoro voice model.

  pip install kokoro-onnx soundfile
  download kokoro-v1.0.int8.onnx and voices-v1.0.bin from
  https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0
  python scripts/make-breaks.py <folder with both files> [voice]
"""
import json, pathlib, subprocess, sys
import soundfile
from kokoro_onnx import Kokoro

models = pathlib.Path(sys.argv[1])
voice = sys.argv[2] if len(sys.argv) > 2 else "am_michael"
here = pathlib.Path(__file__).resolve().parent
out = here.parent / "public" / "audio" / "breaks"
out.mkdir(parents=True, exist_ok=True)
kokoro = Kokoro(str(models / "kokoro-v1.0.int8.onnx"), str(models / "voices-v1.0.bin"))

done = []
for line in json.loads((here / "breaks.json").read_text()):
    samples, rate = kokoro.create(line["text"], voice=voice, speed=0.86, lang="en-us")
    wav = out / "tmp.wav"
    soundfile.write(wav, samples, rate)
    file = out / f"{line['id']}.mp3"
    # A little closer to the microphone, half a second of air on each side, even loudness.
    tone = "highpass=f=70,bass=g=4:f=160,lowpass=f=9000,adelay=500,apad=pad_dur=0.7,loudnorm=I=-18:TP=-2"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-af", tone, "-ar", "24000", "-ac", "1", "-b:a", "64k", file], check=True)
    seconds = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]))
    wav.unlink()
    done.append({**line, "file": f"breaks/{file.name}", "seconds": round(seconds, 2)})
    print(line["id"], round(seconds, 1))
(out / "breaks.json").write_text(json.dumps(done, indent=2) + "\n")
