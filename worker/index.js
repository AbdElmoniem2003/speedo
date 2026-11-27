// Cloudflare Worker: serves the Angular app (static assets) and proxies /backend/* to an
// HTTP-only backend (IP + custom port) using raw TCP sockets, because fetch() cannot reach
// IP addresses or custom ports from a deployed Worker.
import { connect } from "cloudflare:sockets";

const enc = new TextEncoder();
const dec = new TextDecoder();

const DROP_REQ = new Set( [
  "host", "connection", "accept-encoding", "content-length", "origin", "referer",
  "cdn-loop", "x-real-ip", "keep-alive", "transfer-encoding", "upgrade-insecure-requests",
] );
const DROP_RES = new Set( [ "transfer-encoding", "connection", "keep-alive", "content-length" ] );

function concat ( a, b )
{
  const out = new Uint8Array( a.length + b.length );
  out.set( a, 0 );
  out.set( b, a.length );
  return out;
}

function concatAll ( parts )
{
  let n = 0;
  for ( const p of parts ) n += p.length;
  const out = new Uint8Array( n );
  let o = 0;
  for ( const p of parts ) { out.set( p, o ); o += p.length; }
  return out;
}

function findHeaderEnd ( buf )
{
  for ( let i = 0; i + 3 < buf.length; i++ )
  {
    if ( buf[ i ] === 13 && buf[ i + 1 ] === 10 && buf[ i + 2 ] === 13 && buf[ i + 3 ] === 10 ) return i;
  }
  return -1;
}

// Returns decoded bytes when the chunked body is complete, otherwise null.
function decodeChunked ( buf )
{
  const parts = [];
  let pos = 0;
  for ( ; ; )
  {
    let eol = -1;
    for ( let i = pos; i + 1 < buf.length; i++ )
    {
      if ( buf[ i ] === 13 && buf[ i + 1 ] === 10 ) { eol = i; break; }
    }
    if ( eol === -1 ) return null;
    const size = parseInt( dec.decode( buf.subarray( pos, eol ) ).split( ";" )[ 0 ].trim(), 16 );
    if ( Number.isNaN( size ) ) throw new Error( "Bad chunk size from backend" );
    pos = eol + 2;
    if ( size === 0 ) return concatAll( parts );
    if ( pos + size + 2 > buf.length ) return null;
    parts.push( buf.slice( pos, pos + size ) );
    pos += size + 2;
  }
}

async function rawHttp ( host, port, method, path, headers, body )
{
  const socket = connect( { hostname: host, port } );
  try
  {
    const writer = socket.writable.getWriter();
    let head = `${ method } ${ path } HTTP/1.1\r\nHost: ${ host }:${ port }\r\nConnection: close\r\nAccept-Encoding: identity\r\n`;
    for ( const [ k, v ] of headers ) head += `${ k }: ${ v }\r\n`;
    if ( body.length || ( method !== "GET" && method !== "HEAD" ) ) head += `Content-Length: ${ body.length }\r\n`;
    head += "\r\n";
    await writer.write( concat( enc.encode( head ), body ) );
    writer.releaseLock();

    const reader = socket.readable.getReader();
    let buf = new Uint8Array( 0 );
    let headEnd = -1, bodyStart = 0, status = 0;
    let resHeaders = [], chunked = false, contentLength = null, noBody = false;

    for ( ; ; )
    {
      const { value, done } = await reader.read();
      if ( value ) buf = concat( buf, value );

      if ( headEnd === -1 )
      {
        headEnd = findHeaderEnd( buf );
        if ( headEnd !== -1 )
        {
          const lines = dec.decode( buf.subarray( 0, headEnd ) ).split( "\r\n" );
          status = parseInt( lines[ 0 ].split( " " )[ 1 ], 10 );
          for ( const line of lines.slice( 1 ) )
          {
            const i = line.indexOf( ":" );
            if ( i > 0 ) resHeaders.push( [ line.slice( 0, i ).trim(), line.slice( i + 1 ).trim() ] );
          }
          const te = ( resHeaders.find( ( [ k ] ) => k.toLowerCase() === "transfer-encoding" ) || [] )[ 1 ] || "";
          const cl = ( resHeaders.find( ( [ k ] ) => k.toLowerCase() === "content-length" ) || [] )[ 1 ];
          chunked = te.toLowerCase().includes( "chunked" );
          contentLength = cl !== undefined ? parseInt( cl, 10 ) : null;
          noBody = method === "HEAD" || status === 204 || status === 304;
          bodyStart = headEnd + 4;
        }
      }

      if ( headEnd !== -1 )
      {
        if ( noBody ) return { status, headers: resHeaders, body: new Uint8Array( 0 ) };
        const bodyBytes = buf.subarray( bodyStart );
        if ( chunked )
        {
          const n = bodyBytes.length;
          const endsWithTerminator = n >= 5 && bodyBytes[ n - 5 ] === 48 && bodyBytes[ n - 4 ] === 13 &&
            bodyBytes[ n - 3 ] === 10 && bodyBytes[ n - 2 ] === 13 && bodyBytes[ n - 1 ] === 10;
          if ( endsWithTerminator )
          {
            const d = decodeChunked( bodyBytes );
            if ( d ) return { status, headers: resHeaders, body: d };
          }
        } else if ( contentLength !== null && bodyBytes.length >= contentLength )
        {
          return { status, headers: resHeaders, body: bodyBytes.slice( 0, contentLength ) };
        }
      }
      if ( done ) break;
    }

    if ( headEnd === -1 ) throw new Error( "Empty or invalid response from backend" );
    const rest = buf.slice( bodyStart );
    if ( chunked )
    {
      const d = decodeChunked( rest );
      if ( !d ) throw new Error( "Incomplete chunked response from backend" );
      return { status, headers: resHeaders, body: d };
    }
    return { status, headers: resHeaders, body: rest };
  } finally
  {
    try { socket.close(); } catch ( _ ) { /* ignore */ }
  }
}

export default {
  async fetch ( request, env )
  {
    const url = new URL( request.url );
    const host = env.BACKEND_HOST;
    const port = Number( env.BACKEND_PORT );
    const origin = `http://${ host }:${ port }`;
    const path = ( url.pathname.replace( /^\/backend/, "" ) || "/" ) + url.search;

    try
    {
      const fwd = [];
      for ( const [ k, v ] of request.headers )
      {
        const key = k.toLowerCase();
        if ( DROP_REQ.has( key ) || key.startsWith( "cf-" ) || key.startsWith( "sec-" ) || key.startsWith( "x-forwarded" ) ) continue;
        fwd.push( [ k, v ] );
      }
      const body = request.method === "GET" || request.method === "HEAD"
        ? new Uint8Array( 0 )
        : new Uint8Array( await request.arrayBuffer() );

      const r = await rawHttp( host, port, request.method, path, fwd, body );

      const headers = new Headers();
      for ( const [ k, v ] of r.headers )
      {
        const key = k.toLowerCase();
        if ( DROP_RES.has( key ) ) continue;
        headers.append( k, key === "location" ? v.split( origin ).join( "/backend" ) : v );
      }

      const type = headers.get( "content-type" ) || "";
      if ( type.includes( "json" ) && !headers.get( "content-encoding" ) )
      {
        // Rewrite absolute backend URLs (e.g. image links) so they also go through the proxy
        const text = dec.decode( r.body ).split( origin ).join( "/backend" );
        return new Response( text, { status: r.status, headers } );
      }
      const noBody = r.status === 204 || r.status === 304;
      return new Response( noBody ? null : r.body, { status: r.status, headers } );
    } catch ( err )
    {
      return new Response( "Backend proxy error: " + ( err && err.message ? err.message : String( err ) ), { status: 502 } );
    }
  },
};
