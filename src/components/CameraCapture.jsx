import { useEffect, useRef, useState } from 'react'

export default function CameraCapture({ onCapture, onClose }) {
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const mountedRef = useRef(true)
  const [status, setStatus] = useState('loading')
  const [error, setError] = useState('')
  const [capturedUrl, setCapturedUrl] = useState('')
  const [capturedBlob, setCapturedBlob] = useState(null)

  function stopCamera() {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
  }

  async function startCamera() {
    if (!mountedRef.current) return
    stopCamera()
    setStatus('loading')
    setError('')
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('error')
      setError('Camera capture is unavailable in this browser. Choose a photo from your gallery.')
      return
    }

    let stream
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        })
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      }
    } catch (cameraError) {
      setStatus('error')
      const denied = cameraError?.name === 'NotAllowedError'
        || cameraError?.name === 'PermissionDeniedError'
      setError(
        denied
          ? 'Camera permission was denied. Allow camera access or choose a photo from your gallery.'
          : 'No usable camera was found or it could not be started.',
      )
      return
    }

    streamRef.current = stream
    if (videoRef.current) {
      videoRef.current.srcObject = stream
      await videoRef.current.play().catch(() => undefined)
    }
    setStatus('ready')
  }

  useEffect(() => {
    mountedRef.current = true
    startCamera()
    return () => {
      mountedRef.current = false
      stopCamera()
    }
    // A component instance owns exactly one camera session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!capturedUrl) return undefined
    return () => URL.revokeObjectURL(capturedUrl)
  }, [capturedUrl])

  async function capture() {
    const video = videoRef.current
    if (!video || status !== 'ready') return
    if (!video.videoWidth || !video.videoHeight) {
      setError('The camera is still starting. Try again in a moment.')
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92))
    if (!blob) {
      setError('The photo could not be captured. Please try again.')
      return
    }
    stopCamera()
    setCapturedBlob(blob)
    setCapturedUrl(URL.createObjectURL(blob))
  }

  function retake() {
    if (capturedUrl) URL.revokeObjectURL(capturedUrl)
    setCapturedUrl('')
    setCapturedBlob(null)
    requestAnimationFrame(() => {
      if (mountedRef.current) startCamera()
    })
  }

  function close() {
    stopCamera()
    onClose()
  }

  return (
    <div className="camera-modal" role="dialog" aria-modal="true" aria-label="Camera capture">
      <div className="camera-panel">
        <div className="camera-heading">
          <div>
            <h2>Take a photo</h2>
            <p className="muted small">Rear camera is preferred when available.</p>
          </div>
          <button type="button" className="link" onClick={close}>Close</button>
        </div>

        {capturedUrl ? (
          <img className="camera-preview" src={capturedUrl} alt="Captured streetlight preview" />
        ) : (
          <div className="camera-live-wrap">
            <video ref={videoRef} className="camera-live" muted playsInline />
            {status === 'loading' && <p className="camera-overlay">Starting camera…</p>}
          </div>
        )}

        {error && <p className="alert" role="alert">{error}</p>}

        {capturedUrl ? (
          <div className="button-row camera-actions">
            <button type="button" className="btn btn-secondary" onClick={retake}>Retake</button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => capturedBlob && onCapture(capturedBlob)}
              disabled={!capturedBlob}
            >
              Use photo
            </button>
          </div>
        ) : (
          <div className="camera-actions">
            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={capture}
              disabled={status !== 'ready'}
            >
              Capture photo
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
