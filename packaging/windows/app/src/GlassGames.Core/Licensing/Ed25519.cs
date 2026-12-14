using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

namespace GlassGames.Licensing;

/// <summary>An Ed25519 public key (RFC 8032): checks signatures, signs nothing. BouncyCastle does the arithmetic.</summary>
public sealed class PublicKey
{
    private readonly Ed25519PublicKeyParameters _key;

    private PublicKey(Ed25519PublicKeyParameters key) => _key = key;

    public byte[] Raw => _key.GetEncoded();

    /// <summary>The key from its raw 32 bytes, or null when they aren't a valid key.</summary>
    public static PublicKey? FromRaw(byte[] raw)
    {
        if (raw.Length != 32) return null;
        try { return new PublicKey(new Ed25519PublicKeyParameters(raw, 0)); } catch (ArgumentException) { return null; }
    }

    /// <summary>The key from base64url text of its raw 32 bytes.</summary>
    public static PublicKey? FromText(string text) => B64Url.Decode(text) is { Length: 32 } raw ? FromRaw(raw) : null;

    public bool IsValidSignature(byte[] signature, byte[] message)
    {
        if (signature.Length != 64) return false;
        try
        {
            var v = new Ed25519Signer();
            v.Init(false, _key);
            v.BlockUpdate(message, 0, message.Length);
            return v.VerifySignature(signature);
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException) { return false; }
    }
}
