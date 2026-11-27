import { connect } from 'cloudflare:sockets';

const UPSTREAM_HOST = '209.250.237.58';
const UPSTREAM_PORT = 5031;
const UPSTREAM_ORIGIN = `http://${ UPSTREAM_HOST }:${ UPSTREAM_PORT }`;

export default {
  async fetch ( request, env )
  {
    const url = new URL( request.url );
    const isApi = url.pathname.startsWith( '/api/' );
    const isImg = url.pathname.startsWith( '/img/' );

    if ( !isApi && !isImg )
    {
      return env.ASSETS.fetch( request );
    }

    const upstreamPath = isImg ? url.pathname.slice( 4 ) : url.pathname;
    const socket = connect( { hostname: UPSTREAM_HOST, port: UPSTREAM_PORT } );

    try
    {
      const hasBody = ![ 'GET', 'HEAD' ].includes( request.method );
      const reqBody = hasBody
        ? new Uint8Array( await request.arrayBuffer() )
        : new Uint8Array( 0 );

      const skipReqHeaders = new Set( [
        'host',
        'connection',
        'accept-encoding',
        'content-length',
        'transfer-encoding',
      ] );

      let head = `${ request.method } ${ upstreamPath }${ url.search } HTTP/1.1\r\n`;
      head += `Host: ${ UPSTREAM_HOST }:${ UPSTREAM_PORT }\r\n`;
      head += `Connection: close\r\n`;
      head += `Accept-Encoding: identity\r\n`;

      for ( const [ key, value ] of request.headers.entries() )
      {
        const lower = key.toLowerCase();
        if ( !skipReqHeaders.has( lower ) && !lower.startsWith( 'cf-' ) )
        {
          head += `${ key }: ${ value }\r\n`;
        }
      }

      if ( reqBody.byteLength > 0 )
      {
        head += `Content-Length: ${ reqBody.byteLength }\r\n`;
      }
      head += '\r\n';

      const writer = socket.writable.getWriter();
      await writer.write( new TextEncoder().encode( head ) );
      if ( reqBody.byteLength > 0 )
      {
        await writer.write( reqBody );
      }
      writer.releaseLock();

      const reader = socket.readable.getReader();
      const parts = [];
      while ( true )
      {
        const { done, value } = await reader.read();
        if ( done ) break;
        parts.push( value );
      }

      const raw = concatBytes( parts );
      const headerEnd = findHeaderEnd( raw );
      if ( headerEnd === -1 )
      {
        return new Response( 'Invalid upstream response', { status: 502 } );
      }

      const headerText = new TextDecoder().decode( raw.subarray( 0, headerEnd ) );
      const lines = headerText.split( '\r\n' );
      const status = parseInt( lines[ 0 ].split( ' ' )[ 1 ], 10 ) || 502;

      const resHeaders = new Headers();
      let isChunked = false;

      for ( let i = 1; i < lines.length; i++ )
      {
        const colon = lines[ i ].indexOf( ':' );
        if ( colon === -1 ) continue;
        const key = lines[ i ].slice( 0, colon ).trim();
        const value = lines[ i ].slice( colon + 1 ).trim();
        const lower = key.toLowerCase();

        if ( lower === 'transfer-encoding' && value.toLowerCase().includes( 'chunked' ) )
        {
          isChunked = true;
          continue;
        }
        if ( [ 'connection', 'keep-alive', 'transfer-encoding', 'content-length' ].includes( lower ) )
        {
          continue;
        }
        resHeaders.append( key, value );
      }

      if ( status === 204 || status === 304 )
      {
        return new Response( null, { status, headers: resHeaders } );
      }

      let bodyBytes = raw.subarray( headerEnd + 4 );
      if ( isChunked )
      {
        bodyBytes = decodeChunked( bodyBytes );
      }

      const contentType = resHeaders.get( 'content-type' ) || '';
      if ( isApi && contentType.includes( 'application/json' ) )
      {
        const jsonText = new TextDecoder()
          .decode( bodyBytes )
          .replaceAll( `${ UPSTREAM_ORIGIN }/`, `${ url.origin }/img/` );
        return new Response( jsonText, { status, headers: resHeaders } );
      }

      if ( isImg && status === 200 )
      {
        resHeaders.set( 'Cache-Control', 'public, max-age=86400' );
      }

      return new Response( bodyBytes, { status, headers: resHeaders } );
    } catch ( err )
    {
      return Response.json(
        { error: 'Upstream proxy error', details: String( err ) },
        { status: 502 }
      );
    } finally
    {
      await socket.close().catch( () => { } );
    }
  },
};

function concatBytes ( arrays )
{
  const total = arrays.reduce( ( sum, a ) => sum + a.byteLength, 0 );
  const out = new Uint8Array( total );
  let offset = 0;
  for ( const a of arrays )
  {
    out.set( a, offset );
    offset += a.byteLength;
  }
  return out;
}

function findHeaderEnd ( bytes )
{
  for ( let i = 0; i < bytes.length - 3; i++ )
  {
    if (
      bytes[ i ] === 13 &&
      bytes[ i + 1 ] === 10 &&
      bytes[ i + 2 ] === 13 &&
      bytes[ i + 3 ] === 10
    )
    {
      return i;
    }
  }
  return -1;
}

function decodeChunked ( bytes )
{
  const chunks = [];
  let offset = 0;
  while ( offset < bytes.length )
  {
    let lineEnd = -1;
    for ( let i = offset; i < bytes.length - 1; i++ )
    {
      if ( bytes[ i ] === 13 && bytes[ i + 1 ] === 10 )
      {
        lineEnd = i;
        break;
      }
    }
    if ( lineEnd === -1 ) break;
    const sizeHex = new TextDecoder()
      .decode( bytes.subarray( offset, lineEnd ) )
      .split( ';' )[ 0 ]
      .trim();
    const size = parseInt( sizeHex, 16 );
    if ( Number.isNaN( size ) || size === 0 ) break;
    const start = lineEnd + 2;
    chunks.push( bytes.subarray( start, start + size ) );
    offset = start + size + 2;
  }
  return concatBytes( chunks );
}
