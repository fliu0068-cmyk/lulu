import Foundation
import Speech
import AVFoundation

// One foreground utterance per process. Audio stays in the recognition pipeline.
let engine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
var task: SFSpeechRecognitionTask?
var silence: DispatchWorkItem?
var last = ""
var finished = false

func emit(_ kind: String, _ text: String = "") {
    guard let bytes = try? JSONSerialization.data(withJSONObject: ["kind":kind,"text":text]) else { return }
    FileHandle.standardOutput.write(bytes + Data([10]))
}
func end(_ kind: String, _ text: String = "") {
    if finished { return }
    finished = true
    if engine.isRunning { engine.stop() }
    request.endAudio()
    task?.cancel()
    emit(kind, text)
    exit(0)
}
func listen() {
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier:"zh-CN")),
          recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
        end("error","本机中文离线识别不可用，请检查系统听写语言。"); return
    }
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    let input = engine.inputNode
    let format = input.outputFormat(forBus:0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
        end("error","未检测到可用麦克风。"); return
    }
    input.installTap(onBus:0,bufferSize:1024,format:format) { buffer,_ in request.append(buffer) }
    task = recognizer.recognitionTask(with: request) { result,error in
        DispatchQueue.main.async {
            if let r = result {
                let text = String(r.bestTranscription.formattedString.prefix(800))
                if !text.isEmpty && text != last {
                    last = text
                    emit("partial",text)
                    silence?.cancel()
                    let timer = DispatchWorkItem { end("final",last) }
                    silence = timer
                    DispatchQueue.main.asyncAfter(deadline:.now()+1.6,execute:timer)
                }
                if r.isFinal { end("final",last); return }
            }
            if error != nil { end("error","识别中断，请检查本机语言包和输入设备。") }
        }
    }
    do {
        engine.prepare()
        try engine.start()
        emit("listening")
        DispatchQueue.main.asyncAfter(deadline:.now()+12) { if last.isEmpty { end("error","没有听到语音，已停止。") } }
        DispatchQueue.main.asyncAfter(deadline:.now()+45) { end("final",last) }
    } catch { end("error","麦克风启动失败。") }
}
if CommandLine.arguments.contains("--self-test") {
    emit("partial","测试")
    emit("final","测试完成")
    exit(0)
}
guard CommandLine.arguments.contains("--listen") else {exit(1)}
let parent = getppid()
Timer.scheduledTimer(withTimeInterval: 1,repeats:true) { _ in if getppid() != parent { exit(0) } }
SFSpeechRecognizer.requestAuthorization { state in
    guard state == .authorized else { end("error","未获得语音识别权限。");return }
    AVCaptureDevice.requestAccess(for:.audio){ allowed in
        DispatchQueue.main.async {
            if allowed { listen() } else { end("error","未获得麦克风权限。") }
        }
    }
}
RunLoop.main.run()
