using System;
using System.IO;
using System.IO.Compression;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.Net.Http.Headers;

namespace Lumen.Jellyfin;

/// <summary>
/// Compresse la liste des segments d'une version allégée. Jellyfin y répète une adresse de six cents caractères toutes les
/// trois secondes de film, et l'envoie telle quelle : 1,4 Mo pour un film de deux heures, soit vingt-trois secondes d'image
/// figée sur un lien à 0,5 Mb/s, avant le premier segment (banc du 28/12/2026). Compressée, elle en pèse vingt mille.
///
/// Seulement les listes que Lumen demande : le pont marque leur adresse (<c>LumenLighter</c>). Celles des autres lecteurs, et
/// une réponse déjà compressée, passent telles quelles.
/// </summary>
internal sealed class PlaylistMiddleware
{
    private readonly RequestDelegate _next;

    public PlaylistMiddleware(RequestDelegate next)
    {
        _next = next;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        var request = context.Request;
        if (!HttpMethods.IsGet(request.Method)
            || !(request.Path.Value ?? string.Empty).EndsWith(".m3u8", StringComparison.OrdinalIgnoreCase)
            || !request.Query.ContainsKey("LumenLighter")
            || !request.Headers.AcceptEncoding.ToString().Contains("gzip", StringComparison.OrdinalIgnoreCase)
            || Plugin.Instance?.Configuration is not { Enabled: true, Lighter: true })
        {
            await _next(context).ConfigureAwait(false);
            return;
        }

        var response = context.Response;
        var downstream = response.Body;
        using var produced = new MemoryStream();
        response.Body = produced;
        try
        {
            await _next(context).ConfigureAwait(false);
        }
        finally
        {
            response.Body = downstream;
        }

        produced.Position = 0;
        if (response.StatusCode != StatusCodes.Status200OK || response.Headers.ContainsKey(HeaderNames.ContentEncoding))
        {
            await produced.CopyToAsync(downstream).ConfigureAwait(false);
            return;
        }

        using var packed = new MemoryStream();
        using (var gzip = new GZipStream(packed, CompressionLevel.Optimal, leaveOpen: true))
        {
            await produced.CopyToAsync(gzip).ConfigureAwait(false);
        }

        response.Headers.ContentEncoding = "gzip";
        response.Headers.Append(HeaderNames.Vary, HeaderNames.AcceptEncoding);
        response.ContentLength = packed.Length;
        packed.Position = 0;
        await packed.CopyToAsync(downstream).ConfigureAwait(false);
    }
}
