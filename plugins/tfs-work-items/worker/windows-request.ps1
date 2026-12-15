# A single native Windows request. Input/output are UTF-8 JSON over stdio, never shell code.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    $inputRequest = [Console]::In.ReadToEnd() | ConvertFrom-Json
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Net;
using System.Text;

public class TfsNativeResponse {
    public int status;
    public string text;
    public string kind;
    public string message;
    public string base64;
    public string contentType;
}

public static class TfsNativeRequest {
    public static TfsNativeResponse Send(string url, string method, string body, bool hasBody, string contentType, bool allowInsecureTls, bool binary, long maxBytes) {
        HttpWebResponse response = null;
        try {
            var uri = new Uri(url);
            if ((uri.Scheme != "http" && uri.Scheme != "https") || !String.IsNullOrEmpty(uri.UserInfo))
                return new TfsNativeResponse { kind = "invalid", message = "Invalid TFS URL" };
            var request = (HttpWebRequest)WebRequest.Create(uri);
            request.Credentials = CredentialCache.DefaultNetworkCredentials;
            request.AllowAutoRedirect = false;
            request.Timeout = 25000;
            request.ReadWriteTimeout = 25000;
            request.Method = method;
            request.Accept = binary ? "*/*" : "application/json";
            request.UserAgent = "Orca-TFS-WorkItems";
            // The opt-in exception applies only to this request, not system/user TLS settings.
            if (allowInsecureTls && uri.Scheme == "https")
                request.ServerCertificateValidationCallback = (sender, certificate, chain, errors) => true;
            if (hasBody) {
                byte[] payload = Encoding.UTF8.GetBytes(body);
                request.ContentType = contentType;
                request.ContentLength = payload.Length;
                using (var stream = request.GetRequestStream()) stream.Write(payload, 0, payload.Length);
            }
            try { response = (HttpWebResponse)request.GetResponse(); }
            catch (WebException error) {
                response = error.Response as HttpWebResponse;
                if (response == null) throw;
            }
            using (var stream = response.GetResponseStream())
            using (var bytes = new MemoryStream()) {
                byte[] buffer = new byte[16384];
                int count;
                while ((count = stream.Read(buffer, 0, buffer.Length)) > 0) {
                    if (bytes.Length + count > maxBytes)
                        return new TfsNativeResponse { kind = "size", message = "TFS response exceeds the size limit" };
                    bytes.Write(buffer, 0, count);
                }
                bytes.Position = 0;
                int code = (int)response.StatusCode;
                // Binary (attachments, images): only successful bodies are returned; error bodies stay text.
                if (binary && code >= 200 && code < 300)
                    return new TfsNativeResponse { status = code, base64 = Convert.ToBase64String(bytes.ToArray()), contentType = response.ContentType };
                using (var reader = new StreamReader(bytes, Encoding.UTF8, true))
                    return new TfsNativeResponse { status = (int)response.StatusCode, text = reader.ReadToEnd() };
            }
        }
        catch (WebException error) {
            string kind = "connection";
            if (error.Status == WebExceptionStatus.Timeout || error.Status == WebExceptionStatus.RequestCanceled) kind = "timeout";
            else if (error.Status == WebExceptionStatus.TrustFailure || error.Status == WebExceptionStatus.SecureChannelFailure) kind = "tls";
            return new TfsNativeResponse { kind = kind, message = error.Message };
        }
        catch (Exception error) { return new TfsNativeResponse { kind = "connection", message = error.Message }; }
        finally { if (response != null) response.Dispose(); }
    }
}
'@
    $body = if ($null -eq $inputRequest.body) { $null } else { [string]$inputRequest.body }
    $binary = [bool]$inputRequest.binary
    $maxBytes = [long](32 * 1024 * 1024)
    if ($binary -and $inputRequest.maxBytes) { $maxBytes = [long][Math]::Min([long]$inputRequest.maxBytes, [long](64 * 1024 * 1024)) }
    $result = [TfsNativeRequest]::Send([string]$inputRequest.url, [string]$inputRequest.method, $body, ($null -ne $inputRequest.body), [string]$inputRequest.contentType, [bool]$inputRequest.allowInsecureTls, $binary, $maxBytes)
    [Console]::Out.Write(($result | ConvertTo-Json -Compress -Depth 4))
} catch {
    [Console]::Out.Write((@{ kind = 'unavailable'; message = $_.Exception.Message } | ConvertTo-Json -Compress))
    exit 1
}
