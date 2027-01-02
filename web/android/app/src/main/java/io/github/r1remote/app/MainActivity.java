package io.github.r1remote.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import java.util.Arrays;

public class MainActivity extends BridgeActivity {

    private PermissionRequest pendingAudioPermissionRequest;

    private static void safeGrantAudio(PermissionRequest req) {
        if (req == null) {
            return;
        }
        try {
            req.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        } catch (IllegalStateException ignored) {
            // PermissionRequest was already canceled or handled by WebView
        }
    }

    private static void safeDeny(PermissionRequest req) {
        if (req == null) {
            return;
        }
        try {
            req.deny();
        } catch (IllegalStateException ignored) {
            // PermissionRequest was already canceled or handled by WebView
        }
    }

    private final ActivityResultLauncher<String> recordAudioPermissionLauncher =
        registerForActivityResult(new ActivityResultContracts.RequestPermission(), isGranted -> {
            PermissionRequest req = pendingAudioPermissionRequest;
            pendingAudioPermissionRequest = null;
            if (req == null) {
                return;
            }
            if (Boolean.TRUE.equals(isGranted) && !isFinishing() && !isDestroyed()) {
                safeGrantAudio(req);
            } else {
                safeDeny(req);
            }
        });

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            webView.setWebChromeClient(
                new BridgeWebChromeClient(this.bridge) {
                    @Override
                    public void onPermissionRequest(final PermissionRequest request) {
                        if (request == null) {
                            return;
                        }
                        String[] resources = request.getResources();
                        boolean wantsAudio =
                            resources != null &&
                            Arrays.asList(resources).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE);

                        // Least-privilege & strict same-origin check: only local app origin may request mic capture
                        if (!wantsAudio || !isSameAppOrigin(request.getOrigin())) {
                            safeDeny(request);
                            return;
                        }

                        runOnUiThread(() -> {
                            if (isFinishing() || isDestroyed()) {
                                safeDeny(request);
                                return;
                            }
                            if (
                                ContextCompat.checkSelfPermission(
                                    MainActivity.this,
                                    Manifest.permission.RECORD_AUDIO
                                ) == PackageManager.PERMISSION_GRANTED
                            ) {
                                safeGrantAudio(request);
                                return;
                            }
                            if (pendingAudioPermissionRequest != null) {
                                safeDeny(pendingAudioPermissionRequest);
                            }
                            pendingAudioPermissionRequest = request;
                            recordAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO);
                        });
                    }

                    @Override
                    public void onPermissionRequestCanceled(final PermissionRequest request) {
                        runOnUiThread(() -> {
                            if (pendingAudioPermissionRequest == request) {
                                pendingAudioPermissionRequest = null;
                            }
                        });
                        super.onPermissionRequestCanceled(request);
                    }
                }
            );
        }
    }

    @Override
    public void onDestroy() {
        if (pendingAudioPermissionRequest != null) {
            safeDeny(pendingAudioPermissionRequest);
            pendingAudioPermissionRequest = null;
        }
        super.onDestroy();
    }

    private boolean isSameAppOrigin(Uri origin) {
        if (origin == null || this.bridge == null) {
            return false;
        }
        if (matchesUrlOrigin(origin, this.bridge.getLocalUrl())) {
            return true;
        }
        String serverUrl = this.bridge.getServerUrl();
        return serverUrl != null && !serverUrl.isEmpty() && matchesUrlOrigin(origin, serverUrl);
    }

    private static boolean matchesUrlOrigin(Uri origin, String allowedUrl) {
        if (allowedUrl == null || allowedUrl.isEmpty()) {
            return false;
        }
        Uri allowed = Uri.parse(allowedUrl);
        if (
            origin.getScheme() == null ||
            allowed.getScheme() == null ||
            origin.getHost() == null ||
            allowed.getHost() == null
        ) {
            return false;
        }
        return (
            origin.getScheme().equalsIgnoreCase(allowed.getScheme()) &&
            origin.getHost().equalsIgnoreCase(allowed.getHost()) &&
            effectivePort(origin) == effectivePort(allowed)
        );
    }

    private static int effectivePort(Uri uri) {
        int port = uri.getPort();
        if (port != -1) {
            return port;
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }
}
