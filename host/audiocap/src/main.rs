//! Captures the audio of ONE process (WASAPI process loopback, Windows 10 2004+) and writes
//! raw PCM (s16le, 48 kHz, stereo) to stdout in 10 ms chunks. Usage: audiocap <pid> [--mute-local]
//! --mute-local also mutes that process on the host's own speakers (Windows volume mixer), so the
//! person sitting at the host PC only hears the stream of the seat they are watching.
use std::collections::VecDeque;
use std::io::Write;
use wasapi::*;

use windows::core::Interface;
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};

const CHUNK_FRAMES: usize = 480; // 10 ms at 48 kHz

/// Mutes every render session owned by `pid`. Returns true once at least one session was found.
fn mute_local(pid: u32, mute: bool) -> windows::core::Result<bool> {
    unsafe {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let manager: IAudioSessionManager2 = devices.GetDefaultAudioEndpoint(eRender, eConsole)?.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        let mut found = false;
        for i in 0..sessions.GetCount()? {
            let control = sessions.GetSession(i)?;
            if control.cast::<IAudioSessionControl2>()?.GetProcessId()? == pid {
                control.cast::<ISimpleAudioVolume>()?.SetMute(mute, std::ptr::null())?;
                found = true;
            }
        }
        Ok(found)
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pid: u32 = std::env::args().nth(1).ok_or("usage: audiocap <pid>")?.parse()?;
    let mut want_mute = std::env::args().any(|a| a == "--mute-local");
    initialize_mta().ok()?;
    if std::env::args().any(|a| a == "--unmute-local") {
        mute_local(pid, false)?; // undo a previous --mute-local, then capture as usual
    }

    let format = WaveFormat::new(16, 16, SampleType::Int, 48000, 2, None);
    let block = format.get_blockalign() as usize;
    let mut client = AudioClient::new_application_loopback_client(pid, true)?;
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
    client.initialize_client(&format, Direction::Capture, mode, None)?;
    let event = client.set_get_eventhandle()?;
    let capture = client.get_audiocaptureclient()?;
    client.start_stream()?;

    let mut queue: VecDeque<u8> = VecDeque::new();
    let mut out = std::io::stdout().lock();
    let chunk_bytes = block * CHUNK_FRAMES;
    loop {
        while queue.len() >= chunk_bytes {
            let chunk: Vec<u8> = queue.drain(..chunk_bytes).collect();
            if out.write_all(&chunk).and_then(|_| out.flush()).is_err() {
                return Ok(()); // reader went away
            }
        }
        while capture.get_next_packet_size()?.unwrap_or(0) > 0 {
            capture.read_from_device_to_deque(&mut queue)?;
        }
        if want_mute && mute_local(pid, true).unwrap_or(false) {
            want_mute = false; // the session only exists once the game has opened its audio device
        }
        // A silent process delivers no packets, so a timeout is normal: keep waiting.
        let _ = event.wait_for_event(1000);
    }
}
