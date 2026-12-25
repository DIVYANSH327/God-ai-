import React from 'react';

// A torus knot projected into SVG. The wire cross sections follow the curve.
export const Orbit = React.memo(function Orbit() {
  const tau = Math.PI * 2;
  return <svg viewBox="-195 -165 390 330" className="gx-orbit" aria-hidden="true">
    {[130,155,181].map(r=><circle key={r} r={r} fill="none" stroke="#98f3ff" opacity=".14" strokeDasharray={r===155?'2 6':'none'}/>)}
    {Array.from({length:240},(_,i)=>{
      const t=i*tau/240;
      const a=2*t+0.4, r=91+36*Math.cos(3*t), z=Math.sin(3*t);
      return <ellipse key={i} cx={r*Math.cos(a)} cy={r*Math.sin(a)} rx={28+10*z} ry={37}
        transform={`rotate(${a*180/Math.PI+42} ${r*Math.cos(a)} ${r*Math.sin(a)})`}
        fill="none" stroke={z>.55?'#b3ffed':z>-.2?'#48d9f1':'#7774ff'}
        strokeWidth="1.2" opacity={.53+.32*z}/>;
    })}
    {[.1,1.8,3.9,5.3].map(t=><circle key={t} cx={155*Math.cos(t)} cy={155*Math.sin(t)} r="2.6" fill="#d3fcff"/>)}
  </svg>;
});
