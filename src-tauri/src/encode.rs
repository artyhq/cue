use crate::dsp::MIX_RATE;
use flacenc::component::BitRepr;
use flacenc::error::{SourceError, Verify};
use flacenc::source::{Fill, Source};
use std::fs::File;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordingFormat {
    Wav,
    Flac,
    Mp3,
}

impl RecordingFormat {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "flac" => Self::Flac,
            "mp3" => Self::Mp3,
            _ => Self::Wav,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Flac => "flac",
            Self::Mp3 => "mp3",
        }
    }

    pub fn extension(self) -> &'static str {
        self.as_str()
    }

    pub fn filename(self, stamp: &str, slug: &str) -> String {
        format!("{stamp}-{slug}.{}", self.extension())
    }

    /// WAV is written in place. Other formats capture to a sibling WAV, then encode.
    pub fn capture_wav_path(self, final_path: &Path) -> PathBuf {
        match self {
            Self::Wav => final_path.to_path_buf(),
            Self::Flac | Self::Mp3 => {
                let name = final_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "take".into());
                final_path.with_file_name(format!(".cue-partial-{name}.wav"))
            }
        }
    }
}

pub fn finish_recording(
    format: RecordingFormat,
    wav_path: &Path,
    final_path: &Path,
) -> Result<PathBuf, String> {
    if format == RecordingFormat::Wav {
        return Ok(final_path.to_path_buf());
    }
    encode_wav_file(format, wav_path, final_path)?;
    let _ = std::fs::remove_file(wav_path);
    Ok(final_path.to_path_buf())
}

pub fn encode_wav_file(
    format: RecordingFormat,
    wav_path: &Path,
    dest_path: &Path,
) -> Result<(), String> {
    match format {
        RecordingFormat::Wav => {
            if wav_path != dest_path {
                std::fs::copy(wav_path, dest_path).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        RecordingFormat::Flac => encode_flac(wav_path, dest_path),
        RecordingFormat::Mp3 => encode_mp3(wav_path, dest_path),
    }
}

fn open_wav(path: &Path) -> Result<hound::WavReader<BufReader<File>>, String> {
    let reader =
        hound::WavReader::open(path).map_err(|e| format!("Couldn't read the take: {e}"))?;
    let spec = reader.spec();
    if spec.channels != 2 || spec.sample_rate != MIX_RATE || spec.bits_per_sample != 16 {
        return Err("The take isn't 48 kHz 16-bit stereo.".into());
    }
    if spec.sample_format != hound::SampleFormat::Int {
        return Err("The take isn't 16-bit PCM.".into());
    }
    Ok(reader)
}

struct WavPcmSource {
    reader: hound::WavReader<BufReader<File>>,
    frames: usize,
}

impl WavPcmSource {
    fn open(path: &Path) -> Result<Self, String> {
        let reader = open_wav(path)?;
        let frames = reader.duration() as usize;
        Ok(Self { reader, frames })
    }
}

impl Source for WavPcmSource {
    fn channels(&self) -> usize {
        2
    }

    fn bits_per_sample(&self) -> usize {
        16
    }

    fn sample_rate(&self) -> usize {
        MIX_RATE as usize
    }

    fn read_samples<F: Fill>(
        &mut self,
        block_size: usize,
        dest: &mut F,
    ) -> Result<usize, SourceError> {
        let want = block_size.saturating_mul(2);
        let mut buf = Vec::with_capacity(want);
        {
            let mut samples = self.reader.samples::<i16>();
            while buf.len() < want {
                match samples.next() {
                    Some(Ok(sample)) => buf.push(i32::from(sample)),
                    Some(Err(err)) => return Err(SourceError::from_io_error(err)),
                    None => break,
                }
            }
        }
        dest.fill_interleaved(&buf)?;
        Ok(buf.len() / 2)
    }

    fn len_hint(&self) -> Option<usize> {
        Some(self.frames)
    }
}

fn encode_flac(wav_path: &Path, dest_path: &Path) -> Result<(), String> {
    let source = WavPcmSource::open(wav_path)?;
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(|e| format!("Couldn't start the FLAC encoder: {e:?}"))?;
    let stream = flacenc::encode_with_fixed_block_size(&config, source, config.block_size)
        .map_err(|e| format!("Couldn't encode FLAC: {e}"))?;
    let mut sink = flacenc::bitsink::ByteSink::new();
    stream
        .write(&mut sink)
        .map_err(|_| "Couldn't write the FLAC stream.".to_string())?;
    std::fs::write(dest_path, sink.as_slice()).map_err(|e| e.to_string())
}

fn encode_mp3(wav_path: &Path, dest_path: &Path) -> Result<(), String> {
    let mut reader = open_wav(wav_path)?;
    let mut encoder = mp3lame_encoder::Builder::new()
        .ok_or_else(|| "Couldn't start the MP3 encoder.".to_string())?
        .with_num_channels(2)
        .map_err(|e| format!("Couldn't set MP3 channels: {e:?}"))?
        .with_sample_rate(MIX_RATE)
        .map_err(|e| format!("Couldn't set MP3 sample rate: {e:?}"))?
        .with_brate(mp3lame_encoder::Bitrate::Kbps192)
        .map_err(|e| format!("Couldn't set MP3 bitrate: {e:?}"))?
        .with_quality(mp3lame_encoder::Quality::Best)
        .map_err(|e| format!("Couldn't set MP3 quality: {e:?}"))?
        .build()
        .map_err(|e| format!("Couldn't start the MP3 encoder: {e:?}"))?;

    let file = File::create(dest_path).map_err(|e| e.to_string())?;
    let mut out = BufWriter::new(file);
    let mut pcm = Vec::with_capacity(1152 * 2);
    let mut encoded = Vec::new();
    let mut samples = reader.samples::<i16>();

    loop {
        pcm.clear();
        while pcm.len() < 1152 * 2 {
            match samples.next() {
                Some(Ok(sample)) => pcm.push(sample),
                Some(Err(err)) => return Err(format!("Couldn't read the take: {err}")),
                None => break,
            }
        }
        if pcm.is_empty() {
            break;
        }
        if pcm.len() % 2 == 1 {
            pcm.push(0);
        }
        encoded.clear();
        encoded.reserve(mp3lame_encoder::max_required_buffer_size(pcm.len() / 2));
        encoder
            .encode_to_vec(mp3lame_encoder::InterleavedPcm(&pcm), &mut encoded)
            .map_err(|e| format!("Couldn't encode MP3: {e:?}"))?;
        out.write_all(&encoded).map_err(|e| e.to_string())?;
        if pcm.len() < 1152 * 2 {
            break;
        }
    }

    encoded.clear();
    encoded.reserve(16 * 1024);
    encoder
        .flush_to_vec::<mp3lame_encoder::FlushNoGap>(&mut encoded)
        .map_err(|e| format!("Couldn't finish the MP3: {e:?}"))?;
    out.write_all(&encoded).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cue-encode-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_tone_wav(path: &Path, frames: usize) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: MIX_RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        for i in 0..frames {
            let t = i as f32 / MIX_RATE as f32;
            let sample = ((t * 440.0 * std::f32::consts::TAU).sin() * 0.4 * i16::MAX as f32) as i16;
            writer.write_sample(sample).unwrap();
            writer.write_sample(sample).unwrap();
        }
        writer.finalize().unwrap();
    }

    fn read_wav_pcm(path: &Path) -> Vec<i16> {
        hound::WavReader::open(path)
            .unwrap()
            .into_samples::<i16>()
            .map(|s| s.unwrap())
            .collect()
    }

    #[test]
    fn format_parse_defaults_to_wav() {
        assert_eq!(RecordingFormat::parse("wav"), RecordingFormat::Wav);
        assert_eq!(RecordingFormat::parse("FLAC"), RecordingFormat::Flac);
        assert_eq!(RecordingFormat::parse("mp3"), RecordingFormat::Mp3);
        assert_eq!(RecordingFormat::parse(""), RecordingFormat::Wav);
        assert_eq!(RecordingFormat::parse("ogg"), RecordingFormat::Wav);
        assert_eq!(
            RecordingFormat::Flac.filename("2026-12-28-120000", "voice"),
            "2026-12-28-120000-voice.flac"
        );
    }

    #[test]
    fn flac_encode_is_lossless() {
        let dir = temp_dir();
        let wav = dir.join("tone.wav");
        let flac = dir.join("tone.flac");
        let decoded = dir.join("tone-decoded.wav");
        write_tone_wav(&wav, MIX_RATE as usize / 4);

        encode_wav_file(RecordingFormat::Flac, &wav, &flac).unwrap();
        assert!(flac.metadata().unwrap().len() > 0);
        assert!(flac.metadata().unwrap().len() < wav.metadata().unwrap().len());

        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                flac.to_str().unwrap(),
                "-acodec",
                "pcm_s16le",
                decoded.to_str().unwrap(),
            ])
            .status()
            .expect("ffmpeg");
        assert!(status.success());
        assert_eq!(read_wav_pcm(&wav), read_wav_pcm(&decoded));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mp3_encode_writes_mpeg_audio() {
        let dir = temp_dir();
        let wav = dir.join("tone.wav");
        let mp3 = dir.join("tone.mp3");
        write_tone_wav(&wav, MIX_RATE as usize / 4);

        encode_wav_file(RecordingFormat::Mp3, &wav, &mp3).unwrap();
        let bytes = std::fs::read(&mp3).unwrap();
        assert!(bytes.len() > 100);
        assert!(bytes.len() < wav.metadata().unwrap().len() as usize);
        let has_sync = bytes
            .windows(2)
            .any(|w| w[0] == 0xFF && w[1] & 0xE0 == 0xE0);
        let has_id3 = bytes.starts_with(b"ID3");
        assert!(has_sync || has_id3);

        let probe = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,sample_rate,channels",
                "-of",
                "csv=p=0",
                mp3.to_str().unwrap(),
            ])
            .output()
            .expect("ffprobe");
        assert!(probe.status.success());
        let info = String::from_utf8_lossy(&probe.stdout);
        assert!(info.contains("mp3"), "{info}");
        assert!(info.contains("48000"), "{info}");
        assert!(info.contains("2"), "{info}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
